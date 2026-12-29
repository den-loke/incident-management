/// <reference types="@cloudflare/workers-types" />
// Slack slash-command endpoint (`POST /slack/commands`). This is a THIRD Slack
// ingress, distinct from the Events API (/slack/events) and interactivity
// (/slack/interactivity):
//   - Slack POSTs application/x-www-form-urlencoded (NOT JSON), signed the same
//     HMAC way as every other Slack request (verifySlackRequest is generic on
//     the basestring).
//   - We MUST reply within 3s. The reply body is the command's ephemeral
//     response (only the invoking user sees it); heavier work runs in waitUntil.
//
// One command `/incident` with subcommands, so Slack only needs a single slash
// command registered:
//   /incident declare [title]   → open the declare modal (bare) OR declare now (title given)
//   /incident update <text>     → post an update to THIS channel's incident
//   /incident status <status> [note]
//                               → advance THIS channel's incident lifecycle status
//   /incident resolve [note]    → request resolution (joint sign-off) for THIS incident
//   /incident request <title>   → add a feature request to the board (#164)
//   /incident help / (unknown)  → usage
//
// The bare-declare path reuses the SAME declare modal the Home-tab "Declare
// incident" button opens (stakeholders/service.ts: openDeclareModal), so both
// entry points share one modal and one view_submission handler on
// /slack/interactivity. See docs/ARCHITECTURE.md §4.

import { FORCE_CLOSE_CONFIRM_ACTION, forceClosePrecheck, forceCloseQuestion } from "../incidents/forceClose";
import { DISMISS_TRIGGER_ACTION } from "./confirmTriggers";
import { isIncidentResolved, resolvedBeforeSavedNotice, resolvedNotice } from "../incidents/openGuard";
import type { Env } from "../env";
import { verifySlackRequest } from "./verify";
import { defuseUpdateMarkup } from "./escape";
import { D1Db } from "../status/d1";
import { SOAK_UNREADABLE_TEXT, isUnreadableSoak, parseSoakNote } from "../incidents/soak";
import { soakDurationLabel } from "../incidents/soakFormat";
import { declareIncident, postIncidentUpdate } from "../incidents/commands";
import { visibleText } from "../incidents/visibleText";
import { INCIDENT_NAME_MAX, drillName, isBareDrillTag, isDrillIncident, titleTooLongText } from "../incidents/drills";
import { DRILLS_ONLY_NOTICE, DRILLS_ONLY_REFUSAL, isDrillsOnly, slashText } from "../incidents/drillsOnly";
import { requestResolve, tellCardNotPosted } from "../incidents/jointResolve";
import { openDeclareModal } from "../stakeholders/service";
import { auditSlack } from "../audit/log";
import { boardUrl, createRequest, validateRequest, TITLE_MAX } from "../requests/service";
import { escapeMrkdwn, unescapeSlackAmp, unescapeSlackText } from "./escape";
import { ROUTING_PATH_LABEL } from "../status/types";
import { lowTiersText, lowerToSupportLedText, schemeText } from "../status/severityScheme";
import type { SlackClient } from "../clients/slack";
import {
  INCIDENT_STATUSES,
  type IncidentStatus,
} from "../status/types";
import { setClientOverride, slackClientFor } from "../clients/deps";

// --- Test/bypass seam, mirroring the other Slack-touching services. ---
export function __setCommandsSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("slashCommands", f);
}
function buildSlack(env: Env): SlackClient {
  return slackClientFor("slashCommands", env);
}

// Slack requires a status the human types; only the three PRE-resolved
// lifecycle states are settable via `/incident status` (resolve has its own
// joint sign-off command, so "resolved" is intentionally excluded here).
const SETTABLE_STATUSES = INCIDENT_STATUSES.filter(
  (s): s is Exclude<IncidentStatus, "resolved"> => s !== "resolved",
);

interface SlashPayload {
  command: string;
  text: string;
  user_id: string;
  channel_id: string;
  trigger_id: string;
  response_url?: string;
}

/** Slack expects a JSON body; `ephemeral` (default) is visible only to the caller. */
function ephemeral(text: string): Response {
  return new Response(
    JSON.stringify({ response_type: "ephemeral", text }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const NOT_INCIDENT_CHANNEL =
  "This isn't an incident channel — run this inside the channel of an active incident.";

const USAGE = [  "*/incident* — incident commands:",
  "• `/incident declare [title]` — open the declare form, or declare immediately when you pass a title",
  "• `/incident update <text>` — post an update to this incident channel",
  "• `/incident started <when>` — set when the problem really began, e.g. `/incident started 03:00` (before the incident was raised; `clear` to remove)",
  "• `/incident fact <when> <what happened>` — record a fact on the timeline at the time it happened, e.g. `/incident fact 03:00 servers started crashing` (no status change, nothing posted)",
  "• `/incident status <investigating|identified|monitoring> [note]` — advance this incident's status",
  "• `/incident status monitoring until 24h: <note>` — keep watching; I check back after 24 hours (no update reminders while Monitoring)",
  "• `/incident resolve [note]` — request resolution (a different person confirms)",
  "• `/incident escalate <@user> [<@user>…] [message]` — page people for more hands on this incident",
  "• `/incident route <full|partner|minor>` — Full response, or Support-led (partner outage / minor; {LOW_TIERS} only)",
  "• `/incident drill <title>` — start a drill: a practice incident that only involves the drill teams",
  "• `/incident drill page` — in a drill's channel, page the drill on-call (Slack, then SMS and a call)",
  "• `/incident force-close <accidental|not-real|duplicate|other> [details]` — close an accidental incident without a second person (lowest severity only; left out of metrics)",
  "• `/incident request <idea>` — suggest a feature or improvement on the request board (works in any channel)",
].join("\n");

/**
 * Help text in the active severity scheme (#564): "{LOW_TIERS}" becomes the
 * tiers where Support-led is allowed ("SEV3", or "P2 or P3"), and any SEV label
 * becomes the scheme's code.
 */
function schemeUsage(text: string): string {
  return schemeText(text.replaceAll("{LOW_TIERS}", lowTiersText()));
}

/** `/drill help` (#547): the drill commands, which work in any install. */
const DRILL_USAGE = [
  "*/drill* — practice incidents that only involve the drill teams:",
  "• `/drill <title>` (or `/drill start <title>`) — start a drill",
  "• `/drill page` — in a drill's channel, page the drill on-call (Slack, then SMS and a call)",
  "• `/drill update <text>` — post an update to this drill",
  "• `/drill started <when>` — set when the problem really began in this drill (`clear` to remove)",
  "• `/drill fact <when> <what happened>` — record a fact on this drill's timeline at the time it happened",
  "• `/drill status <investigating|identified|monitoring> [note]` — advance this drill's status",
  "• `/drill resolve [note]` — request resolution (a different person confirms)",
  "• `/drill escalate <@user> [<@user>…] [message]` — pull people into this drill",
  "• `/drill route <full|partner|minor>` — Full response, or Support-led ({LOW_TIERS} only)",
  "• `/drill force-close <accidental|not-real|duplicate|other> [details]` — close this drill without a second person (lowest severity only)",
  "• `/drill request <idea>` — suggest a feature or improvement (works in any channel)",
].join("\n");

/** `/drill` subcommands that act on the drill whose channel they're typed in. */
const DRILL_CHANNEL_SUBS = new Set(["update", "status", "fact", "started", "resolve", "escalate", "route", "force-close"]);

/** The subcommand words for force close (#557). */
const FORCE_CLOSE_SUBS = new Set(["force-close", "forceclose", "force_close"]);

const FORCE_CLOSE_USAGE =
  "Usage: `/incident force-close <accidental|not-real|duplicate|other> [details]`. It closes this incident without a second person, " +
  "for an accidental trigger. Duplicate needs the INC-n it repeats; Other needs a reason. Only at the lowest severity. " +
  "It's left out of metrics, has no post-mortem, and can't be undone.";

/**
 * `/incident force-close <reason> [details]` (#557). Checks everything first,
 * then asks the person to confirm with a button (the warning sits above it);
 * nothing changes until they click.
 */
async function handleForceClose(payload: SlashPayload, arg: string, env: Env): Promise<Response> {
  const here = await incidentForChannel(env, payload.channel_id);
  if (!here) return ephemeral(NOT_INCIDENT_CHANNEL);
  const words = arg.split(/\s+/).filter(Boolean);
  if (!words.length) return ephemeral(FORCE_CLOSE_USAGE);
  // "not real" may come as two words.
  let reason = words[0];
  let rest = words.slice(1);
  if (reason.toLowerCase() === "not" && rest[0]?.toLowerCase() === "real") {
    reason = "not_real";
    rest = rest.slice(1);
  }
  const note = visibleText(unescapeSlackText(rest.join(" ")));
  const pre = await forceClosePrecheck(env, here, reason, note);
  if (!pre.ok) {
    const o = pre.outcome;
    if (o.result === "resolved") return ephemeral(resolvedNotice(here));
    if (o.result === "not_found") return ephemeral(NOT_INCIDENT_CHANNEL);
    return ephemeral(o.result === "invalid" ? `${o.message}\n${FORCE_CLOSE_USAGE}` : o.message);
  }
  const question = forceCloseQuestion(here, pre.reason, pre.note, pre.drill);
  return new Response(
    JSON.stringify({
      response_type: "ephemeral",
      text: `Force close ${here}?`,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: question } },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              style: "danger",
              action_id: FORCE_CLOSE_CONFIRM_ACTION,
              text: { type: "plain_text", text: "Force close" },
              value: JSON.stringify({ incident: here, reason: pre.reason, note: pre.note }).slice(0, 1900),
            },
            { type: "button", action_id: DISMISS_TRIGGER_ACTION, text: { type: "plain_text", text: "Cancel" }, value: "dismiss" },
          ],
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** Look up the incident that owns a Slack channel (null if the channel is unmapped). */
async function incidentForChannel(
  env: Env,
  channelId: string,
): Promise<string | null> {
  const row = await new D1Db(env.DB).get<{ incident_id: string }>(
    "SELECT incident_id FROM incident_channels WHERE channel = ?",
    [channelId],
  );
  return row?.incident_id ?? null;
}

/**
 * Handle a slash-command POST. Verifies the signature, then dispatches the
 * subcommand. Returns the ephemeral response Slack shows the caller.
 */
export async function handleSlackCommand(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const rawBody = await request.text();
  const verified = await verifySlackRequest(
    request.headers,
    rawBody,
    env.SLACK_SIGNING_SECRET,
  );
  if (!verified.ok) {
    return new Response(JSON.stringify({ error: verified.reason }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const params = new URLSearchParams(rawBody);
  const payload: SlashPayload = {
    command: params.get("command") ?? "",
    // `&` arrives as `&amp;`; bodies (update, resolve note, escalate) are stored as typed (#361).
    text: unescapeSlackAmp(params.get("text") ?? ""),
    user_id: params.get("user_id") ?? "unknown",
    channel_id: params.get("channel_id") ?? "",
    trigger_id: params.get("trigger_id") ?? "",
    response_url: params.get("response_url") ?? undefined,
  };

  const res = await dispatchCommand(payload, env, ctx);
  // Drills-only mode (#547): every hint in a reply names `/drill`, not `/incident`.
  return isDrillsOnly(env) ? withSlashText(env, res) : res;
}

/** Rewrite an ephemeral reply's text for drills-only mode. */
async function withSlashText(env: Env, res: Response): Promise<Response> {
  if (!(res.headers.get("content-type") ?? "").includes("json")) return res;
  const body = (await res.json()) as Record<string, unknown>;
  if (typeof body.text === "string") body.text = slashText(env, body.text);
  return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
}

/**
 * The first word is the subcommand; the rest is kept as typed, line breaks and
 * runs of spaces included, so an update or note reads the way it was written
 * (#698). Titles and ideas go through `oneLine`.
 */
function splitSubcommand(text: string): { sub: string; arg: string } {
  const [, sub = "", arg = ""] = text.trim().match(/^(\S*)\s*([\s\S]*)$/) ?? [];
  return { sub: sub.toLowerCase(), arg };
}

/** A title sits on one line whatever was typed. */
function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

async function dispatchCommand(payload: SlashPayload, env: Env, ctx: ExecutionContext): Promise<Response> {
  // `/drill` (#547): its own subcommands, in any install. In drills-only mode
  // it is the only command; `/incident` (an older manifest) is refused.
  if (payload.command === "/drill") return handleDrillCommand(payload, env, ctx);
  if (isDrillsOnly(env)) return ephemeral(DRILLS_ONLY_REFUSAL);

  const { sub, arg } = splitSubcommand(payload.text);

  switch (sub) {
    case "":
    case "declare":
      // Slack escapes &, < and > in slash text; the title is stored as typed (#359).
      return handleDeclare(payload, visibleText(unescapeSlackText(oneLine(arg))), env, ctx);
    case "update":
      // Zero-width characters alone are not an update (#483).
      return handleUpdate(payload, defuseUpdateMarkup(visibleText(arg)), env, ctx);
    case "status":
      return handleStatus(payload, arg, env, ctx);
    case "fact":
      return handleFact(payload, arg, env);
    case "started":
      return handleStarted(payload, oneLine(arg), env);
    case "resolve":
      return handleResolve(payload, arg, env, ctx);
    case "escalate":
      return handleEscalate(payload, arg, env, ctx);
    case "drill":
      return handleDrill(payload, visibleText(oneLine(arg)), env, ctx);
    case "route":
      return handleRoute(payload, arg, env);
    case "force-close":
    case "forceclose":
    case "force_close":
      return handleForceClose(payload, arg, env);
    case "request":
    case "suggest":
      // Zero-width characters alone are not an idea (#537).
      return handleFeatureRequest(payload, visibleText(unescapeSlackText(oneLine(arg))), env);
    case "help":
      return ephemeral(schemeUsage(USAGE));
    default:
      return ephemeral(`Unknown subcommand \`${sub}\`.\n\n${schemeUsage(USAGE)}`);
  }
}

/**
 * `/drill …` (#547). `/drill <title>` or `/drill start <title>` starts a drill,
 * `/drill page` pages the drill on-call, and the in-channel commands work like
 * their `/incident` versions but only in a drill's channel. A first word that
 * names a subcommand is the subcommand; `start` lets a title begin with one.
 */
async function handleDrillCommand(payload: SlashPayload, env: Env, ctx: ExecutionContext): Promise<Response> {
  const split = splitSubcommand(payload.text);
  let sub = split.sub;
  const arg = split.arg;
  if (sub === "" || sub === "help") {
    return ephemeral(isDrillsOnly(env) ? `${DRILLS_ONLY_NOTICE}\n\n${schemeUsage(DRILL_USAGE)}` : schemeUsage(DRILL_USAGE));
  }
  if (sub === "start") return handleDrill(payload, visibleText(unescapeSlackText(oneLine(arg))), env, ctx);
  if (sub === "page") return handleDrill(payload, "page", env, ctx);
  if (sub === "request" || sub === "suggest") {
    return handleFeatureRequest(payload, visibleText(unescapeSlackText(oneLine(arg))), env);
  }
  if (FORCE_CLOSE_SUBS.has(sub)) sub = "force-close";
  if (DRILL_CHANNEL_SUBS.has(sub)) {
    // Only on a drill: `/drill resolve` must never touch a real incident.
    const here = await incidentForChannel(env, payload.channel_id);
    if (here && !(await isDrillIncident(env, here))) {
      return ephemeral(
        isDrillsOnly(env)
          ? `\`/drill ${sub}\` works only in a drill's channel, and ${here} isn't a drill.`
          : `\`/drill ${sub}\` works in a drill's channel. ${here} is a real incident: use \`/incident ${sub}\` here.`,
      );
    }
    switch (sub) {
      case "update":
        return handleUpdate(payload, defuseUpdateMarkup(visibleText(arg)), env, ctx);
      case "status":
        return handleStatus(payload, arg, env, ctx);
      case "fact":
        return handleFact(payload, arg, env);
      case "started":
        return handleStarted(payload, oneLine(arg), env);
      case "resolve":
        return handleResolve(payload, arg, env, ctx);
      case "escalate":
        return handleEscalate(payload, arg, env, ctx);
      case "force-close":
        return handleForceClose(payload, arg, env);
      default:
        return handleRoute(payload, arg, env);
    }
  }
  // Anything else is a drill title.
  return handleDrill(payload, visibleText(unescapeSlackText(oneLine(payload.text))), env, ctx);
}

/**
 * `/incident drill <title>` starts a drill; `/incident drill page`, typed in a
 * drill's channel, pages the drill on-call (#317). A drill runs through the
 * real engine but only ever involves the drill teams.
 */
async function handleDrill(
  payload: SlashPayload,
  arg: string,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const here = payload.channel_id ? await incidentForChannel(env, payload.channel_id) : null;
  if (arg.trim().toLowerCase() === "page") {
    if (!here) return ephemeral("Run `/incident drill page` inside a drill's channel. Start one with `/incident drill <title>`.");
    const { pageDrillOnCall, drillPageText } = await import("../incidents/drillPage");
    // Refusals are answered straight away; a page that will go out runs in the background.
    const { isDrillIncident } = await import("../incidents/drills");
    if (!(await isDrillIncident(env, here))) return ephemeral(drillPageText({ result: "not_a_drill" }));
    ctx.waitUntil(
      (async () => {
        const outcome = await pageDrillOnCall(env, here, payload.user_id);
        if (outcome.result !== "paged") {
          await buildSlack(env).postEphemeral(payload.channel_id, payload.user_id, drillPageText(outcome));
        }
      })().catch(() => {}),
    );
    return ephemeral("Paging the drill on-call…");
  }
  if (here) {
    const { alreadyInIncidentText } = await import("./eventRouter");
    const { isIncidentResolved } = await import("../incidents/openGuard");
    // A resolved drill can't be paged (#445), so only offer that while it's live.
    if (await isIncidentResolved(env, here).catch(() => false)) return ephemeral(alreadyInIncidentText(here, true));
    return ephemeral(`${alreadyInIncidentText(here)} To page the drill on-call here, use \`/incident drill page\`.`);
  }
  if (!arg || isBareDrillTag(arg)) {
    return ephemeral(
      "Usage: `/incident drill <title>` starts a drill. It runs like a real incident but only invites and pages the drill teams, and nothing goes to Statuspage or Jira.",
    );
  }
  // The stored name gains a "[DRILL] " tag, so measure that (#348).
  const drillTitle = drillName(arg);
  if (drillTitle.length > INCIDENT_NAME_MAX) return ephemeral(titleTooLongText(drillTitle.length));
  ctx.waitUntil(
    (async () => {
      const { incidentId, channelId, duplicate } = await declareIncident(env, arg, undefined, undefined, undefined, {
        declaredBy: payload.user_id,
        sourceChannel: payload.channel_id || undefined,
        dedupe: true,
        drill: true,
      });
      if (duplicate) return;
      await auditSlack(env, payload.user_id, "incident.declare", { type: "incident", id: incidentId }, { via: "slash", drill: true });
      if (channelId) await buildSlack(env)
        .postMessage(channelId, `Drill started by <@${payload.user_id}>.`)
        .catch(() => {});
    })(),
  );
  return ephemeral(`Starting drill *${arg}*… I'll spin up its channel now.`);
}

/** Reply for a slash declare whose title is only a drill tag (#347). */
const DECLARE_TAG_ONLY =
  "What's wrong? Add a short title after the tag, for example `/incident declare [DRILL] checkout is returning errors`. Nothing was declared.";

/**
 * `/incident declare` — bare opens the modal; with a title declares immediately
 * (default SEV2, changeable in-channel afterwards). Both paths converge on the
 * shared declareIncident() so behaviour matches the web + message-trigger paths.
 */
async function handleDeclare(
  payload: SlashPayload,
  title: string,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // Already in an incident's channel: don't open another from here (#200).
  const here = payload.channel_id ? await incidentForChannel(env, payload.channel_id) : null;
  if (here) {
    const { alreadyInIncidentReply } = await import("./eventRouter");
    return ephemeral(await alreadyInIncidentReply(env, here));
  }
  if (!title) {
    // Open the SHARED declare modal (same one the Home-tab button opens).
    // views.open needs the trigger_id promptly; do it in waitUntil and ack with
    // an empty 200 so Slack shows no message.
    ctx.waitUntil(openDeclareModal(env, payload.trigger_id).catch(() => {}));
    return new Response(null, { status: 200 });
  }
  // Only a drill tag ("[E2E]", "[DRILL]") is no title at all (#347).
  if (isBareDrillTag(title)) return ephemeral(DECLARE_TAG_ONLY);
  // Same 200-character limit as the web, MCP and practice doors (#348).
  if (title.length > INCIDENT_NAME_MAX) return ephemeral(titleTooLongText(title.length));
  ctx.waitUntil(
    (async () => {
      const { incidentId, channelId, duplicate } = await declareIncident(env, title, undefined, undefined, undefined, {
        declaredBy: payload.user_id,
        sourceChannel: payload.channel_id || undefined,
        dedupe: true,
      });
      if (duplicate) {
        // Nothing new was opened (#147). The source channel got the pointer;
        // when declared from the incident channel itself, say it there.
        if (channelId && (!payload.channel_id || payload.channel_id === channelId)) {
          await buildSlack(env).postMessage(channelId, `<@${payload.user_id}> ${duplicate.notice}`).catch(() => {});
        }
        return;
      }
      await auditSlack(env, payload.user_id, "incident.declare", { type: "incident", id: incidentId }, { via: "slash" });
      if (channelId) await buildSlack(env)
        .postMessage(channelId, `Incident declared by <@${payload.user_id}>.`)
        .catch(() => {});
    })(),
  );
  return ephemeral(`Declaring *${title}*… I'll spin up its channel now.`);
}

/** Ephemeral follow-up to the caller when an accepted command wasn't saved (#495). Best-effort. */
async function tellNotSaved(env: Env, payload: SlashPayload, text: string): Promise<void> {
  await buildSlack(env)
    .postEphemeral(payload.channel_id, payload.user_id, text)
    .catch(() => {});
}

/** `/incident update <text>` — post an update to THIS channel's incident. */
const FACT_USAGE =
  "Usage: `/incident fact <when> <what happened>`. <when> is a time in " +
  "{TZ}: `03:00`, `3am`, `2026-12-23 03:00`, or `now`. Add UTC for a UTC time: `03:00 UTC`. For example: " +
  "`/incident fact 03:00 checkout-api errors started climbing`.";

/**
 * `/incident fact <when> <text>` (#600): record something that happened at a
 * given time on this incident's timeline. Not an update: no status change,
 * nothing posted in the channel, only an ephemeral confirmation.
 */
async function handleFact(payload: SlashPayload, arg: string, env: Env): Promise<Response> {
  const { splitWhenAndFact, addIncidentFact } = await import("../incidents/facts");
  const tz = env.ONCALL_TZ || "UTC";
  const usage = FACT_USAGE.replace("{TZ}", tz);
  const incidentId = await incidentForChannel(env, payload.channel_id);
  if (!incidentId) return ephemeral(NOT_INCIDENT_CHANNEL);
  const text = visibleText(unescapeSlackText(arg));
  if (!text) return ephemeral(usage);
  const parsed = splitWhenAndFact(text, new Date(), tz);
  if (!parsed || !parsed.body) return ephemeral(`I couldn't read a time and a fact there.\n${usage}`);
  const r = await addIncidentFact(env, incidentId, { occurredAt: parsed.occurredAt, body: parsed.body, actor: `slack:${payload.user_id}` });
  if (!r.ok) return ephemeral(r.message);
  await auditSlack(env, payload.user_id, "incident.fact.add", { type: "incident", id: incidentId }, { fact_id: r.fact.id, occurred_at: r.fact.occurred_at, via: "slash" });
  const { readableTime } = await import("../incidents/answerer");
  return ephemeral(`Fact added to ${incidentId}'s timeline at ${readableTime(r.fact.occurred_at, tz)}: “${r.fact.body}”. It isn't posted in the channel and doesn't change the status.`);
}

/**
 * `/incident started <when>` (#606): when the problem really began, which can
 * be before the incident was raised. `clear` removes it. Ephemeral reply only.
 */
async function handleStarted(payload: SlashPayload, arg: string, env: Env): Promise<Response> {
  const tz = env.ONCALL_TZ || "UTC";
  const usage =
    `Usage: \`/incident started <when>\`, where <when> is a time in ${tz}: \`03:00\`, \`3am\`, \`2026-12-23 03:00\` or \`now\`. Add UTC for a UTC time: \`03:00 UTC\`. ` +
    "`/incident started clear` removes it.";
  const incidentId = await incidentForChannel(env, payload.channel_id);
  if (!incidentId) return ephemeral(NOT_INCIDENT_CHANNEL);
  const text = visibleText(unescapeSlackText(arg));
  if (!text) return ephemeral(usage);
  const { parseFactTime } = await import("../incidents/facts");
  const { setIncidentStartedAt } = await import("../incidents/startedAt");
  const clear = /^(clear|none|unset|remove)$/i.test(text);
  const at = clear ? null : parseFactTime(text, new Date(), tz);
  if (!clear && !at) return ephemeral(`I couldn't read that time.\n${usage}`);
  const r = await setIncidentStartedAt(env, incidentId, at, `slack:${payload.user_id}`);
  if (!r.ok) return ephemeral(r.message);
  if (r.changed) await auditSlack(env, payload.user_id, "incident.started_at.set", { type: "incident", id: incidentId }, { started_at: r.startedAt, previous: r.previous, via: "slash" });
  if (!r.startedAt) return ephemeral(r.changed ? `Cleared when the problem started on ${incidentId}.` : `${incidentId}: the problem start wasn't set, so nothing changed.`);
  const { readableTime } = await import("../incidents/answerer");
  return ephemeral(`${incidentId}: the problem started at ${readableTime(r.startedAt, tz)}. Time to detect now runs from then to when the incident was raised.`);
}

async function handleUpdate(
  payload: SlashPayload,
  text: string,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!text) return ephemeral("Usage: `/incident update <what changed>`");
  const incidentId = await incidentForChannel(env, payload.channel_id);
  if (!incidentId) return ephemeral(NOT_INCIDENT_CHANNEL);
  if (await isIncidentResolved(env, incidentId)) return ephemeral(resolvedNotice(incidentId));
  ctx.waitUntil(
    (async () => {
      // A resolve can land between the check above and this write; then nothing
      // is saved, so say so instead of leaving "Update posted" standing (#495).
      if (!(await postIncidentUpdate(env, incidentId, `<@${payload.user_id}>: ${text}`))) {
        await tellNotSaved(env, payload, resolvedBeforeSavedNotice(incidentId));
        return;
      }
      await auditSlack(env, payload.user_id, "incident.update.post", { type: "incident", id: incidentId }, { status: null, via: "slash" });
    })(),
  );
  return ephemeral(`Update posted: “${text}”`);
}

/**
 * `/incident status <status> [note]` — advance THIS channel's incident to a
 * pre-resolved lifecycle state, with an optional note as the update body.
 */
async function handleStatus(
  payload: SlashPayload,
  arg: string,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const statusRaw = arg.trim().split(/\s+/)[0] ?? "";
  // Punctuation after the status word is how people type it ("identified: bad
  // deploy", "identified, bad deploy"), so it separates the note like a space (#324).
  // A dash that starts a list on the next line belongs to the note (#698).
  const typed = arg.trim().match(/^([a-z]+)(?:(?:[\s:,.;\-—–]*\n[^\S\n]*(?=[-—–]\s)|[\s:,.;\-—–]+)([\s\S]*))?$/i);
  const status = (typed?.[1] ?? "").toLowerCase();
  // A note of only zero-width characters is no note (#483).
  const note = defuseUpdateMarkup(visibleText(typed?.[2]));
  const allowed = SETTABLE_STATUSES as readonly string[];
  if (!allowed.includes(status)) {
    return ephemeral(
      `Usage: \`/incident status <${SETTABLE_STATUSES.join("|")}> [note]\`` +
        (statusRaw ? `\n\`${statusRaw}\` is not a settable status.` : ""),
    );
  }
  const incidentId = await incidentForChannel(env, payload.channel_id);
  if (!incidentId) return ephemeral(NOT_INCIDENT_CHANNEL);
  if (await isIncidentResolved(env, incidentId)) return ephemeral(resolvedNotice(incidentId));
  const elsewhere = await wrongIncidentNamed(env, note, incidentId);
  if (elsewhere) return ephemeral(elsewhere);
  // "monitoring until 24h: fix deployed" starts a soak with a check-back time (#280).
  if (status === "monitoring" && isUnreadableSoak(note)) {
    return ephemeral(SOAK_UNREADABLE_TEXT);
  }
  const soak = status === "monitoring" ? parseSoakNote(note) : undefined;
  const body = (soak ? soak.rest : note) || `Status set to *${status}* by <@${payload.user_id}>.`;
  ctx.waitUntil(
    (async () => {
      const saved = await postIncidentUpdate(env, incidentId, body, status as IncidentStatus, {
        by: `<@${payload.user_id}>`,
        soakMs: soak?.durationMs,
      });
      if (!saved) {
        await tellNotSaved(env, payload, resolvedBeforeSavedNotice(incidentId, "status change"));
        return;
      }
      await auditSlack(env, payload.user_id, "incident.update.post", { type: "incident", id: incidentId }, { status, via: "slash", ...(soak ? { soak_ms: soak.durationMs } : {}) });
    })(),
  );
  return ephemeral(
    soak
      ? `Status → *${status}*. I'll check back in ${soakDurationLabel(soak.durationMs)} and hold the update reminders until then.`
      : `Status → *${status}*.`,
  );
}

/** Usage line for `/incident route`, in the response names (#366). Exported for tests. */
export const ROUTE_USAGE =
  "Usage: `/incident route <full|partner|minor>`. *Full response* = Engineering Lead and Support Lead; " +
  "*Support-led* (`partner` for a partner outage, `minor` otherwise) = Support Lead only, nobody paged, {LOW_TIERS} only. " +
  "`internal`, `external`, `support` and `support-led` also work.";

/** `/incident route <full|partner|minor>` — change the response (#202, #366). */
async function handleRoute(payload: SlashPayload, arg: string, env: Env): Promise<Response> {
  const { setRoutingPath, parseRoute } = await import("../incidents/routing");
  const [want = "", ...restWords] = arg.trim().split(/\s+/);
  const to = parseRoute(want === "support-only" ? "support" : want);
  if (!to) return ephemeral(schemeUsage(ROUTE_USAGE));
  const incidentId = await incidentForChannel(env, payload.channel_id);
  if (!incidentId) return ephemeral(NOT_INCIDENT_CHANNEL);
  // "route minor INC-<other> is support only" typed here was meant for the other incident (#471).
  const elsewhere = await wrongIncidentNamed(env, restWords.join(" "), incidentId);
  if (elsewhere) return ephemeral(elsewhere);
  const outcome = await setRoutingPath(env, incidentId, to, payload.user_id);
  if (outcome === "resolved") return ephemeral(resolvedNotice(incidentId));
  if (outcome === "full_required") {
    return ephemeral(lowerToSupportLedText());
  }
  if (outcome === "changed") {
    await auditSlack(env, payload.user_id, "incident.route.set", { type: "incident", id: incidentId }, { routing_path: to, via: "slash" });
    return ephemeral(`Response → *${ROUTING_PATH_LABEL[to]}*.`);
  }
  return ephemeral(`${incidentId} is already ${ROUTING_PATH_LABEL[to]}.`);
}

/**
 * A state-changing slash command typed in one incident's channel whose note
 * names a DIFFERENT, known incident was most likely meant for that one: the
 * reply that points at the right channel, or undefined to carry on. The same
 * rule as @mention commands (#323); used by status, resolve (#394), route and
 * escalate (#471). `/incident update` is exempt because an update body naming
 * another incident is normal (#394).
 */
async function wrongIncidentNamed(env: Env, note: string, incidentId: string): Promise<string | undefined> {
  const { otherIncidentNamed, wrongChannelText } = await import("./eventRouter");
  const other = await otherIncidentNamed(new D1Db(env.DB), note, incidentId);
  return other ? wrongChannelText(incidentId, other, "`/incident update <text>`") : undefined;
}

/** `/incident resolve [note]` — request resolution (joint sign-off). */
async function handleResolve(
  payload: SlashPayload,
  note: string,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const incidentId = await incidentForChannel(env, payload.channel_id);
  if (!incidentId) return ephemeral(NOT_INCIDENT_CHANNEL);
  if (await isIncidentResolved(env, incidentId)) return ephemeral(resolvedNotice(incidentId));
  // Mentions and disguised links in the note are shown plainly, as for updates (#665).
  note = defuseUpdateMarkup(note);
  const elsewhere = await wrongIncidentNamed(env, note, incidentId);
  if (elsewhere) return ephemeral(elsewhere);
  ctx.waitUntil(
    (async () => {
      const req = await requestResolve(env, incidentId, payload.channel_id, payload.user_id, note || undefined);
      await auditSlack(env, payload.user_id, "incident.resolve.request", { type: "incident", id: incidentId }, { via: "slash" });
      if (req && !req.card_posted) await tellCardNotPosted(env, payload.channel_id, payload.user_id, payload.response_url);
    })(),
  );
  return ephemeral(
    "Resolution requested — a different person needs to confirm in-channel.",
  );
}

/**
 * `/incident escalate <@user> [message]` — page a specific person out-of-band
 * for more hands on the incident the caller is already running (§5). DMs the
 * target a message linking THIS incident's channel; also drops a note in-channel
 * so the team sees the escalation. Not the on-call ladder — this is a direct,
 * human-initiated page, so no role/rotation gate.
 */
async function handleEscalate(
  payload: SlashPayload,
  arg: string,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // Slack renders a mention in command text as `<@U123|name>` (or bare `<@U123>`).
  // (Char class includes '_' to match this suite's U_ALICE-style ids; real Slack
  // ids are alphanumeric, a strict subset.)
  const incidentId = await incidentForChannel(env, payload.channel_id);
  if (!incidentId) return ephemeral(NOT_INCIDENT_CHANNEL);
  const { parseEscalateTargets, checkEscalateTargets, escalateToUser } = await import("../incidents/escalate");
  const parsed = parseEscalateTargets(arg);
  if (!parsed) {
    return ephemeral("Usage: `/incident escalate <@user> [message]` — mention who to page.");
  }
  const { note } = parsed;
  // A note naming another open incident means the page was meant for that one (#471).
  const elsewhere = await wrongIncidentNamed(env, note, incidentId);
  if (elsewhere) return ephemeral(elsewhere);
  // Nobody is pulled into a closed incident (#540).
  if (await isIncidentResolved(env, incidentId)) return ephemeral(resolvedNotice(incidentId));
  // Everyone mentioned up front is paged (#335), not only the first; yourself
  // and the incident app are refused with a reason instead of "paged".
  const slack = buildSlack(env);
  const { page: targets, refused: lines } = await checkEscalateTargets(slack, payload.user_id, parsed.targets);
  if (targets.length === 0) return ephemeral(lines.join("\n"));

  ctx.waitUntil(
    (async () => {
      const reason = note ? `: “${note}”` : ".";
      for (const target of targets) {
        await escalateToUser(env, slack, {
          incidentId,
          channelId: payload.channel_id,
          from: payload.user_id,
          target,
          reason,
          via: "slash",
        });
      }
    })(),
  );
  // The DM has not been sent yet: say "paging", and that the channel will say
  // if it could not be delivered, rather than promise it landed.
  const who = targets.map((t) => `<@${t}>`).join(", ");
  lines.unshift(`Paging ${who} to help on this incident. The channel will say if a message could not be delivered.`);
  return ephemeral(lines.join("\n"));
}


/**
 * `/incident request <idea>` — add a feature request to the board (#164), with
 * the caller's upvote. Works in any channel. Bare, it links to the board.
 */
async function handleFeatureRequest(payload: SlashPayload, title: string, env: Env): Promise<Response> {
  const board = boardUrl(env);
  if (!title) {
    return ephemeral(
      `Usage: \`/incident request <your idea>\`. Everyone's requests are on the board, where you can upvote them: <${board}|Feature requests>`,
    );
  }
  const invalid = validateRequest(title, "");
  if (invalid === "title_too_long") {
    return ephemeral(`Keep the title under ${TITLE_MAX} characters, then add details on the board: <${board}|Feature requests>`);
  }
  const created = await createRequest(env, { title, createdBy: payload.user_id });
  await auditSlack(env, payload.user_id, "feature_request.create", { type: "feature_request", id: created.id }, { via: "slash", title });
  return ephemeral(
    `Added *${escapeMrkdwn(created.title)}* to the feature request board with your upvote. ` +
      `<${boardUrl(env, created.id)}|Add details or see what others asked for>`,
  );
}
