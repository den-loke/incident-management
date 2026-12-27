/// <reference types="@cloudflare/workers-types" />
// On-call notifiers. See docs/SPEC_ONCALL.md §3a.
//
// The escalation ladder decides WHO to page at what level; a Notifier decides
// HOW they're reached. Slack is always on; Twilio (SMS/voice) is added in slice 4
// behind this same interface, config-gated so it never breaks the Slack path.

import { sevCode } from "../status/severityScheme";
import { responseLabel, type RoutingPath } from "../status/types";
import type { Env } from "../env";
import type { SlackClient } from "../clients/slack";
import type { TwilioClient } from "../clients/twilio";
import { RestTwilioClient } from "../clients/twilio";
import { incidentPathForAlert, slackAlertDescription, type AlertRow } from "./alerts";
import type { Responder } from "./rotation";
import { escapeMrkdwn } from "../slack/escape";
import { setClientOverride, slackClientFor } from "../clients/deps";

// Test seam (same pattern as the other on-call/Slack modules).
export function __setNotifierSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("oncallNotifier", f);
}
function buildSlack(env: Env): SlackClient {
  return slackClientFor("oncallNotifier", env);
}

// Twilio test seam. Distinct from the "is Twilio configured" check below: an
// override forces the Twilio path on in tests even without real env credentials.
let twilioOverride: ((env: Env) => TwilioClient) | undefined;
export function __setNotifierTwilioClient(f: ((env: Env) => TwilioClient) | undefined): void {
  twilioOverride = f;
}
/**
 * Build a Twilio client, or null when Twilio is not configured. Mirrors the
 * StatuspageSink gating: unset ONCALL_TWILIO_* → null → Slack-only, no error.
 * A test override always wins (so tests exercise the path without real creds).
 */
function buildTwilio(env: Env): TwilioClient | null {
  if (twilioOverride) return twilioOverride(env);
  if (env.ONCALL_TWILIO_ACCOUNT_SID && env.ONCALL_TWILIO_AUTH_TOKEN && env.ONCALL_TWILIO_FROM) {
    return new RestTwilioClient(env.ONCALL_TWILIO_ACCOUNT_SID, env.ONCALL_TWILIO_AUTH_TOKEN);
  }
  return null;
}

export const ACK_ACTION_PREFIX = "oncall_ack:";
export const CREATE_INCIDENT_ACTION_PREFIX = "oncall_create_incident:";
/** "Add to open incident" on an alert page: opens the picker of open incidents (#227). */
export const ATTACH_ACTION_PREFIX = "oncall_attach:";
/** One picker button: `oncall_attach_to:<alertId>:<incidentId>`, value = incident id. */
export const ATTACH_TO_ACTION_PREFIX = "oncall_attach_to:";

function attachButton(alertId: string): unknown {
  return {
    type: "button",
    text: { type: "plain_text", text: "Add to open incident" },
    action_id: `${ATTACH_ACTION_PREFIX}${alertId}`,
    value: alertId,
  };
}

/**
 * Per-level channel policy (§3a). Hard-coded default, env-overridable via
 * ONCALL_CHANNEL_POLICY — NOT a config builder, just a comma-separated escape
 * hatch per level, e.g. "slack+sms|slack+sms+voice|slack". Slack is always
 * forced on for every level regardless of policy so paging never goes dark.
 */
export type PolicyChannel = "sms" | "voice";

const DEFAULT_POLICY: PolicyChannel[][] = [
  ["sms"], // L0 — Slack (implicit) + SMS
  ["sms", "voice"], // L1 — Slack + SMS + a ringing phone (the "wake up")
  [], // L2 — Slack @channel only; never phone-blast the whole team
];

function policyForLevel(env: Env, level: number): PolicyChannel[] {
  const raw = env.ONCALL_CHANNEL_POLICY;
  if (!raw) return DEFAULT_POLICY[Math.min(level, DEFAULT_POLICY.length - 1)] ?? [];
  const levels = raw.split("|");
  const spec = levels[Math.min(level, levels.length - 1)] ?? "";
  const out: PolicyChannel[] = [];
  for (const tok of spec.split("+").map((t) => t.trim().toLowerCase())) {
    if (tok === "sms" || tok === "voice") out.push(tok);
  }
  return out;
}

/** What channel a page went out on, recorded in oncall_escalations. */
export type PageChannel = "slack" | "sms" | "voice";

export interface PageResult {
  channel: PageChannel;
  provider_sid?: string; // Twilio SID (slice 4); for Slack, the page message ts (lets a ✅ reaction ack).
  /** false when the send threw — recorded as delivery_status 'failed'. */
  ok: boolean;
}

/** Ack / Create-incident buttons for a level 0/1 page. */
function pageBlocks(alert: AlertRow, level: number, mention: string): unknown[] {
  const sev = alert.severity ? ` (${sevCode(alert.severity)})` : "";
  if (alert.is_drill === 1) {
    // A drill page (#317): says so first, and only offers Ack (it already belongs to its drill).
    return [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${mention} :test_tube: *Drill page${sev}, not a real alert* — ${escapeMrkdwn(alert.title)}\n${slackAlertDescription(alert.body)}\n_Escalation level ${level}. Click Ack to acknowledge._`,
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Ack" },
            style: "primary",
            action_id: `${ACK_ACTION_PREFIX}${alert.id}`,
            value: alert.id,
          },
        ],
      },
    ];
  }
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${mention} :rotating_light: *Alert${sev}* — ${escapeMrkdwn(alert.title)}\n${slackAlertDescription(alert.body)}\n_Escalation level ${level}. Click Ack to acknowledge._`,
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Ack" },
          style: "primary",
          action_id: `${ACK_ACTION_PREFIX}${alert.id}`,
          value: alert.id,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Create incident" },
          action_id: `${CREATE_INCIDENT_ACTION_PREFIX}${alert.id}`,
          value: alert.id,
        },
        attachButton(alert.id),
      ],
    },
  ];
}

/**
 * Slack notifier — always on. Posts to the on-call alerts channel (the incident
 * channel if the alert is already linked to one, else ONCALL_FALLBACK_CHANNEL).
 * At level 2 there is no specific target; `mention` is @channel.
 */
export async function pageViaSlack(
  env: Env,
  channel: string,
  alert: AlertRow,
  level: number,
  target: Responder | null,
): Promise<PageResult> {
  const slack = buildSlack(env);
  const mention =
    level >= 2 ? "<!channel>" : target ? `<@${target.id}>` : "";
  // The on-call manager is a real person: never copied on a drill page (#317).
  const managerPing =
    level === 1 && env.ONCALL_MANAGER && alert.is_drill !== 1 ? ` (cc <@${env.ONCALL_MANAGER}>)` : "";
  let ts: string;
  try {
    ts = await slack.postBlocks(
      channel,
      `Alert: ${escapeMrkdwn(alert.title)} (level ${level})`,
      pageBlocks(alert, level, `${mention}${managerPing}`),
    );
  } catch {
    // Record the attempt as failed rather than throwing — the ladder must still
    // advance and the timeline should show the miss. Slack is our always-on
    // channel, so a failure here is exactly what delivery status exists to surface.
    return { channel: "slack", ok: false };
  }
  return { channel: "slack", ok: true, provider_sid: ts };
}

/** SMS body for a page — short, with the ack instruction. */
function smsBody(alert: AlertRow, level: number): string {
  const sev = alert.severity ? ` [${sevCode(alert.severity)}]` : "";
  if (alert.is_drill === 1) return `DRILL, not a real alert${sev} (L${level}): ${alert.title}. Reply Y or ACK to acknowledge.`;
  return `ALERT${sev} (L${level}): ${alert.title}. Reply Y or ACK to acknowledge.`;
}

/**
 * TwiML for a voice page: read the alert, then gather a single digit. Pressing 1
 * posts to /api/twilio/voice which acks by provider_sid. Kept inline (no config
 * surface); the ack correlation is the Call SID recorded in oncall_escalations.
 */
function voiceTwiml(env: Env, alert: AlertRow, level: number): string {
  const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
  const action = `${base}/api/twilio/voice`;
  const sev = alert.severity ? ` severity ${sevCode(alert.severity)}` : "";
  const say =
    alert.is_drill === 1
      ? `This is a drill, not a real alert. Drill page level ${level}.${sev}. ${alert.title}. Press 1 to acknowledge.`
      : `On call alert level ${level}.${sev}. ${alert.title}. Press 1 to acknowledge.`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response><Gather numDigits="1" action="${esc(action)}" method="POST">` +
    `<Say>${esc(say)}</Say></Gather>` +
    `<Say>No input received. Goodbye.</Say></Response>`
  );
}

/**
 * Page a target over Twilio per the level policy. Returns one PageResult per
 * channel that actually fired (SMS and/or voice). No-ops (returns []) when:
 * Twilio is unconfigured, there is no specific target (level 2 broadcast), the
 * target has no phone, or the policy asks for nothing at this level. Never
 * throws out — a Twilio failure is swallowed so the Slack page always stands.
 */
export async function pageViaTwilio(
  env: Env,
  alert: AlertRow,
  level: number,
  target: Responder | null,
): Promise<PageResult[]> {
  const twilio = buildTwilio(env);
  if (!twilio) return []; // unconfigured → Slack-only
  if (!target || !target.phone) return []; // no specific person / no number
  const from = env.ONCALL_TWILIO_FROM;
  if (!from) return [];

  const wanted = policyForLevel(env, level);
  const results: PageResult[] = [];
  for (const ch of wanted) {
    try {
      if (ch === "sms") {
        const sid = await twilio.sendSms({ to: target.phone, from, body: smsBody(alert, level) });
        results.push({ channel: "sms", provider_sid: sid, ok: true });
      } else if (ch === "voice") {
        const sid = await twilio.placeCall({ to: target.phone, from, twiml: voiceTwiml(env, alert, level) });
        results.push({ channel: "voice", provider_sid: sid, ok: true });
      }
    } catch {
      // Non-fatal for the Slack page / sweep, but RECORD the miss so the timeline
      // shows Failed instead of the notification vanishing.
      results.push({ channel: ch, ok: false });
    }
  }
  return results;
}

/**
 * Text and call one named person for an escalation (#641). Null when texts and
 * calls aren't set up here (no Twilio), else one result per attempt. There is
 * nothing to acknowledge by phone: the message says to join in Slack.
 */
export async function textAndCallPerson(
  env: Env,
  phone: string,
  m: { incidentId: string; name: string; drill: boolean },
): Promise<PageResult[] | null> {
  const twilio = buildTwilio(env);
  const from = env.ONCALL_TWILIO_FROM;
  if (!twilio || !from) return null;
  const title = m.name.replace(/\s+/g, " ").slice(0, 120);
  const lead = m.drill ? "DRILL, not a real incident: " : "";
  const sms = `${lead}You're needed in ${m.incidentId} (${title}). Join its channel in Slack. No reply needed.`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const say = `${m.drill ? "This is a drill, not a real incident. " : ""}You are needed in incident ${m.incidentId.replace(/-/g, " ")}. ${title}. Please join the incident channel in Slack.`;
  const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc(say)}</Say><Pause length="1"/><Say>${esc(say)}</Say></Response>`;
  const out: PageResult[] = [];
  try {
    out.push({ channel: "sms", ok: true, provider_sid: await twilio.sendSms({ to: phone, from, body: sms }) });
  } catch {
    out.push({ channel: "sms", ok: false });
  }
  try {
    out.push({ channel: "voice", ok: true, provider_sid: await twilio.placeCall({ to: phone, from, twiml }) });
  } catch {
    out.push({ channel: "voice", ok: false });
  }
  return out;
}

/**
 * Page every notifier for a level and return one PageResult per channel that
 * fired (Slack always first, then Twilio SMS/voice per policy). The escalation
 * ladder records one oncall_escalations row per result, so a phone ack can be
 * correlated back to its provider_sid.
 */
export async function pageAlert(
  env: Env,
  channel: string,
  alert: AlertRow,
  level: number,
  target: Responder | null,
): Promise<PageResult[]> {
  const slack = await pageViaSlack(env, channel, alert, level, target);
  const twilio = await pageViaTwilio(env, alert, level, target);
  return [slack, ...twilio];
}

/**
 * Post an external-routed alert as a comms notice to the alerts/comms channel
 * (ONCALL_FALLBACK_CHANNEL) with a Create-incident button — instead of paging
 * on-call. For upstream/partner signals we communicate; a human promotes to an
 * incident on the external routing path if warranted. Best-effort. See
 * oncall/routing.ts + ROADMAP "Alert routing".
 */
/**
 * How Create incident will open an external-routed alert (#366): SEV1/SEV2
 * always get a Full response; anything else is Support-led and pages nobody.
 * `path` is the incident path it opens on: "external" (Partner outage) for a
 * partner alert, "support" (Minor) for a customer's Zendesk ticket (#498).
 * Exported for tests.
 */
export function partnerOpensAs(severity: string | null | undefined, path: RoutingPath = "external"): string {
  const sev = severity === "sev1" || severity === "sev2" ? severity : "sev3";
  const label = responseLabel(path, sev);
  return sev === "sev3"
    ? `Create incident opens it as ${label}, nobody paged.`
    : `Create incident opens it as ${label}: ${sevCode(sev)} needs an Engineering Lead.`;
}

/**
 * The "nobody was paged" footer of an external notice. Shared by the first post
 * and the re-fire refresh so the two cannot drift (#411).
 */
export function externalRoutedNote(severity: string | null | undefined, path: RoutingPath = "external"): string {
  return `Routed external: not paging on-call. ${partnerOpensAs(severity, path)}`;
}

/**
 * Heading of an external notice. A customer's Zendesk ticket is not a partner
 * alert, so it doesn't say so (#498). Shared by the first post and the refresh.
 */
export function externalNoticeHeading(alert: Pick<AlertRow, "route" | "source" | "severity" | "title">): string {
  const sev = alert.severity ? ` (${sevCode(alert.severity)})` : "";
  return incidentPathForAlert(alert) === "support"
    ? `:ticket: *Customer ticket${sev}* — ${escapeMrkdwn(alert.title)}`
    : `:satellite_antenna: *Upstream/partner alert${sev}* — ${escapeMrkdwn(alert.title)}`;
}

export async function notifyAlertRouted(env: Env, alert: AlertRow): Promise<void> {
  const channel = env.ONCALL_FALLBACK_CHANNEL;
  if (!channel) return; // nowhere to post; no-op (never errors).
  const slack = buildSlack(env);
  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${externalNoticeHeading(alert)}\n${slackAlertDescription(alert.body)}\n_${externalRoutedNote(alert.severity, incidentPathForAlert(alert))}_`,
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Create incident" },
          action_id: `${CREATE_INCIDENT_ACTION_PREFIX}${alert.id}`,
          value: alert.id,
        },
        attachButton(alert.id),
      ],
    },
  ];
  try {
    const kind = incidentPathForAlert(alert) === "support" ? "Customer ticket" : "Upstream alert";
    const ts = await slack.postBlocks(channel, `${kind}: ${escapeMrkdwn(alert.title)}`, blocks);
    await recordAlertMessage(env, alert.id, channel, ts);
  } catch {
    /* non-fatal */
  }
}

/**
 * Post an "alert promoted to incident" notice into the alert's paging channel,
 * linking the new incident channel (and the dashboard, if APP_BASE_URL is set).
 * Best-effort — a Slack failure never blocks the promotion. Uses the same seam
 * as the pager so tests observe it via FakeSlackClient. See docs/SPEC_ONCALL.md §5.
 */
export async function notifyPromotion(
  env: Env,
  pagingChannel: string,
  incidentChannel: string | null,
  incidentId: string,
): Promise<void> {
  const slack = buildSlack(env);
  const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
  const dash = base ? ` (<${base}/incidents/${incidentId}|dashboard>)` : "";
  try {
    await slack.postMessage(
      pagingChannel,
      incidentChannel
        ? `:fire: Alert promoted to incident <#${incidentChannel}>${dash}.`
        : `:fire: Alert promoted to incident *${incidentId}*${dash}. Slack couldn't create its channel, so work it from the dashboard.`,
    );
  } catch {
    /* non-fatal */
  }
}

/**
 * Remember a Slack message that carries an alert's buttons, so recovery can
 * rewrite it (issue #167). Best-effort.
 */
export async function recordAlertMessage(env: Env, alertId: string, channel: string, ts: string): Promise<void> {
  if (!ts) return;
  try {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO oncall_alert_messages (alert_id, channel, ts) VALUES (?, ?, ?)",
    )
      .bind(alertId, channel, ts)
      .run();
  } catch {
    /* non-fatal */
  }
}

/** Slack date token that renders in each reader's own time zone. */
function slackTime(iso: string): string {
  const secs = Math.floor(new Date(iso).getTime() / 1000);
  return `<!date^${secs}^{date_short_pretty} {time}|${iso}>`;
}

/** Who acked, as Slack mrkdwn: a Slack mention for Slack/web users, "phone" for Twilio. */
export function ackerLabel(ackedBy: string): string {
  if (ackedBy.startsWith("twilio:")) return "phone";
  const id = ackedBy.startsWith("web:") ? ackedBy.slice(4) : ackedBy;
  if (/^[UW][A-Z0-9]+$/.test(id)) return `<@${id}>`;
  return escapeMrkdwn(id);
}

/** The incident an alert was promoted to, with its channel, for linking. */
async function promotedIncident(env: Env, alert: AlertRow): Promise<{ id: string; channel: string | null } | null> {
  if (!alert.incident_id) return null;
  try {
    const row = await env.DB.prepare("SELECT channel FROM incident_channels WHERE incident_id = ? LIMIT 1")
      .bind(alert.incident_id)
      .first<{ channel: string }>();
    return { id: alert.incident_id, channel: row?.channel ?? null };
  } catch {
    return { id: alert.incident_id, channel: null };
  }
}

/** "<#C…> (INC-n, dashboard)" — where the alert is being handled. */
function incidentRef(env: Env, inc: { id: string; channel: string | null }): string {
  const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
  const id = base ? `<${base}/incidents/${encodeURIComponent(inc.id)}|${escapeMrkdwn(inc.id)}>` : escapeMrkdwn(inc.id);
  return inc.channel ? `<#${inc.channel}> (${id})` : id;
}

/** Who last acked this alert, if anyone. Best-effort. */
async function ackOf(env: Env, alertId: string): Promise<string | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT acked_by FROM oncall_escalations WHERE alert_id = ? AND acked_at IS NOT NULL ORDER BY acked_at DESC LIMIT 1",
    )
      .bind(alertId)
      .first<{ acked_by: string | null }>();
    return row ? row.acked_by ?? "someone" : null;
  } catch {
    return null;
  }
}

/** Rewrite every Slack message posted for this alert (pages and notices). Best-effort per message. */
async function rewriteAlertMessages(env: Env, alertId: string, text: string, blocks: unknown[]): Promise<void> {
  let rows: { channel: string; ts: string }[] = [];
  try {
    const res = await env.DB.prepare("SELECT channel, ts FROM oncall_alert_messages WHERE alert_id = ?")
      .bind(alertId)
      .all<{ channel: string; ts: string }>();
    rows = res.results ?? [];
  } catch {
    return;
  }
  if (rows.length === 0) return;
  const slack = buildSlack(env);
  for (const r of rows) {
    try {
      await slack.updateMessage(r.channel, r.ts, text, blocks);
    } catch {
      /* non-fatal */
    }
  }
}

/**
 * Rewrite every Slack message posted for this alert to "Recovered at …" with
 * the Ack / Create incident buttons removed, so nobody acts on a cleared
 * signal (issue #167). If the alert was promoted, point at the incident it
 * became instead of prompting a new declare (issue #184), and leave out the
 * alert's own severity (the incident may have moved on from it).
 */
export async function markAlertMessagesRecovered(env: Env, alert: AlertRow, recoveredAt: string): Promise<void> {
  const inc = await promotedIncident(env, alert);
  const sev = !inc && alert.severity ? ` (${sevCode(alert.severity)})` : "";
  // Someone acked it and it cleared on its own: nothing to declare (#227).
  const ack = inc ? null : await ackOf(env, alert.id);
  const tail = inc
    ? `Handled in ${incidentRef(env, inc)}.`
    : ack
      ? `Acked by ${ackerLabel(ack)}.`
      : "Declare an incident if it's still a problem.";
  const text = `Recovered: ${escapeMrkdwn(alert.title)}`;
  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `:white_check_mark: *Recovered${sev}* — ${escapeMrkdwn(alert.title)}\n_The source recovered at ${slackTime(recoveredAt)}. ${tail}_`,
      },
    },
  ];
  await rewriteAlertMessages(env, alert.id, text, blocks);
}

/**
 * Rewrite an open alert's Slack messages to show who acked it and whether it
 * became an incident (issue #185). Called after an ack and after a promotion.
 * - acked: "Acked by @x", Ack button gone, Create incident kept until promoted;
 * - promoted: link to the incident, Create incident gone (Ack kept while the
 *   alert is still firing, since the ladder still runs until someone acks).
 * Recovered alerts are left to markAlertMessagesRecovered.
 */
export async function refreshAlertMessages(
  env: Env,
  alert: AlertRow,
  ack: { by: string; at: string } | null,
): Promise<void> {
  if (alert.status === "resolved") return;
  const inc = await promotedIncident(env, alert);
  const sev = alert.severity ? ` (${sevCode(alert.severity)})` : "";
  const lines: string[] = [];
  const external = alert.route === "external";
  if (ack) {
    lines.push(`:eyes: *Acked${sev}* — ${escapeMrkdwn(alert.title)}`);
  } else if (external) {
    lines.push(externalNoticeHeading(alert));
  } else if (alert.is_drill === 1) {
    lines.push(`:test_tube: *Drill page${sev}, not a real alert* — ${escapeMrkdwn(alert.title)}`);
  } else {
    lines.push(`:rotating_light: *Alert${sev}* — ${escapeMrkdwn(alert.title)}`);
  }
  const description = slackAlertDescription(alert.body);
  if (description) lines.push(description);
  const notes: string[] = [];
  // Until someone acks or promotes it, an external notice keeps saying nobody
  // was paged, even after a re-fire (#411).
  if (external && !ack && !inc) notes.push(externalRoutedNote(alert.severity, incidentPathForAlert(alert)));
  if (alert.refire_count && alert.refire_count > 0 && alert.last_fired_at) {
    const times = alert.refire_count === 1 ? "once" : `${alert.refire_count} times`;
    notes.push(`Fired again ${times}, last at ${slackTime(alert.last_fired_at)}.`);
  }
  if (ack) notes.push(`Acked by ${ackerLabel(ack.by)} at ${slackTime(ack.at)}. Escalation stopped.`);
  // Who was paged, how, and where it moved on to (#637).
  let ladder: string | null = null;
  try {
    const { alertPage, pageLine } = await import("./pagingStatus");
    const page = await alertPage(env, alert.id);
    if (page && (page.steps.length > 1 || page.failed_deliveries > 0)) ladder = `Paged: ${pageLine(page, { outcome: false, label: false })}`;
  } catch {
    /* best-effort */
  }
  if (inc) {
    notes.push(
      alert.attached_by
        ? `Added to ${incidentRef(env, inc)} by ${ackerLabel(alert.attached_by)}.`
        : `Promoted to ${incidentRef(env, inc)}.`,
    );
  }
  if (notes.length) lines.push(`_${notes.join(" ")}_`);
  if (ladder) lines.push(ladder);

  const buttons: unknown[] = [];
  // External notices never page, so they never had an Ack button.
  if (!ack && !external) {
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: "Ack" },
      style: "primary",
      action_id: `${ACK_ACTION_PREFIX}${alert.id}`,
      value: alert.id,
    });
  }
  if (!inc) {
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: "Create incident" },
      action_id: `${CREATE_INCIDENT_ACTION_PREFIX}${alert.id}`,
      value: alert.id,
    });
    buttons.push(attachButton(alert.id));
  }
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: lines.join("\n") } }];
  if (buttons.length) blocks.push({ type: "actions", elements: buttons });
  const text = `${ack ? "Acked" : "Alert"}: ${escapeMrkdwn(alert.title)}`;
  await rewriteAlertMessages(env, alert.id, text, blocks);
}

/** One plain line into an incident channel about its originating alert. Best-effort. */
export async function notifyIncidentOfAlert(env: Env, channel: string, text: string): Promise<void> {
  try {
    await buildSlack(env).postMessage(channel, text);
  } catch {
    /* non-fatal */
  }
}

/** Ephemeral reply to a late Create incident click on an alert that already recovered. */
export async function explainRecoveredAlert(env: Env, channel: string, user: string): Promise<void> {
  try {
    await buildSlack(env).postEphemeral(
      channel,
      user,
      "This alert already recovered. Declare an incident if it's still a problem.",
    );
  } catch {
    /* non-fatal */
  }
}

/** Ephemeral one-liner to whoever clicked a button on an alert page. Best-effort. */
export async function tellAlertClicker(env: Env, channel: string, user: string, text: string): Promise<void> {
  try {
    await buildSlack(env).postEphemeral(channel, user, text);
  } catch {
    /* non-fatal */
  }
}

/**
 * Ephemeral picker for "Add to open incident" (#227): one button per open
 * incident, newest first. No modal, and nothing is linked until one is picked.
 */
export async function postAttachPicker(
  env: Env,
  channel: string,
  user: string,
  alert: AlertRow,
  incidents: { id: string; name: string }[],
  more: boolean,
): Promise<void> {
  const label = (i: { id: string; name: string }) => {
    const t = `${i.id}: ${i.name}`;
    return t.length > 70 ? `${t.slice(0, 69)}…` : t;
  };
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Which open incident is handling *${escapeMrkdwn(alert.title)}*? The alert stops paging on-call, and its re-fires and recovery are noted in that incident.${more ? "\n_Showing the 10 most recent open incidents._" : ""}`,
      },
    },
    {
      type: "actions",
      elements: incidents.map((i) => ({
        type: "button",
        text: { type: "plain_text", text: label(i) },
        action_id: `${ATTACH_TO_ACTION_PREFIX}${alert.id}:${i.id}`,
        value: i.id,
      })),
    },
  ];
  try {
    await buildSlack(env).postEphemeralBlocks(channel, user, "Pick the open incident to add this alert to.", blocks);
  } catch {
    /* non-fatal */
  }
}
