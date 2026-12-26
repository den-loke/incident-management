/// <reference types="@cloudflare/workers-types" />
// Sticky in-Slack incident "dashboard" — ONE pinned Block Kit message that is
// the channel's control surface. Posted + pinned on declare; every later state
// change (status, severity, role claim, resolve) chat.update()s THIS SAME
// message in place instead of posting a fresh panel. So the channel keeps a
// single, always-current card at the top: current status/severity, who holds
// each role, and the action buttons — people find "what to do" without
// remembering slash commands. Requested 2026-09-11.
//
// The buttons reuse the existing control action_ids (controls.ts) and role
// claim action_ids (roles/service.ts), so the interactivity handler already
// dispatches them — no new wiring there. Roles/controls are folded INTO this
// one card, replacing the two separate panels that used to be re-posted.

import { sevCode } from "../status/severityScheme";
import { readRegions, refreshRegions, regionsMrkdwn, type RegionId } from "./regions";
import { readComponentIds } from "./incidentComponents";
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { SlackClient } from "../clients/slack";
import { RoleStore } from "../roles/store";
import { ROLE_LABEL, type IncidentRole } from "../roles/types";
import { rolesFor } from "../roles/service";
import { CLAIM_ACTION_PREFIX } from "../roles/service";
import { ROUTE_ACTION_PREFIX } from "./routing";

/** The dashboard card's overflow menu; each option's value is an existing control/route action id. */
export const DASH_MORE_ACTION = "inc_dash_more";
import {
  RESPONSE_LABEL,
  RESPONSE_MEANING,
  needsFullResponse,
  responseFor,
  responseLabel,
  SEVERITY_LABEL,
  type IncidentSeverity,
  type IncidentStatus,
  type RoutingPath,
} from "../status/types";
import { escapeMrkdwn } from "../slack/escape";
import { loadIncidentMaintenance, type IncidentMaintenance } from "../maintenance/overlap";
import { soakLine } from "./soak";
import {
  CONTROL_UPDATE_ACTION,
  CONTROL_STATUS_ACTION,
  CONTROL_ESCALATE_ACTION,
  CONTROL_SEVERITY_ACTION,
  CONTROL_FORCE_CLOSE_ACTION,
  CONTROL_RESOLVE_ACTION,
} from "./controls";
import { setClientOverride, slackClientFor } from "../clients/deps";

// Test/bypass seam mirroring the other services.
export function __setDashboardSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("dashboard", f);
}
function buildSlack(env: Env): SlackClient {
  return slackClientFor("dashboard", env);
}

const STATUS_LABEL: Record<IncidentStatus, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

const STATUS_EMOJI: Record<IncidentStatus, string> = {
  investigating: ":mag:",
  identified: ":wrench:",
  monitoring: ":eyes:",
  resolved: ":white_check_mark:",
};

export interface DashboardState {
  incidentId: string;
  name: string;
  status: IncidentStatus;
  severity: IncidentSeverity;
  routingPath: RoutingPath;
  holders: Partial<Record<IncidentRole, string>>;
  appBaseUrl?: string;
  /** Affected regions; [] or omitted = all regions. */
  regions?: RegionId[];
  /** Names of affected status-page components; [] or omitted = none marked. */
  components?: string[];
  /** The latest human-written update (#224): text, author mrkdwn, ISO time. */
  latestUpdate?: { text: string; by?: string; at?: string };
  /** The latest auto-generated summary of the channel: text, ISO time. */
  currentSummary?: { text: string; at?: string };
  /** Planned maintenance overlapping this incident, or just before it (#286). */
  maintenance?: Pick<IncidentMaintenance, "title" | "starts_at" | "ends_at" | "in_progress">[];
  /** Check-back time of a Monitoring soak, ISO (#280). */
  monitoringUntil?: string;
  /** Closed by one person without the two-person resolve (#557). */
  forceClosed?: boolean;
  /** Pages and escalations still waiting for an answer (#637), one mrkdwn line each. */
  paging?: string[];
  /** A drill (#317); with forceClosed, decides whether the closed card offers Archive (#624). */
  isDrill?: boolean;
  /** Archived (#624). */
  archived?: boolean;
}

/** The card's Page on-call button (#641), handled in the background by the interactivity handler. */
export const PAGE_ONCALL_ACTION = "inc_ctl_page_oncall";

/** The closed card's Archive button (#624), with a confirm: it archives the channel for everyone. */
export const ARCHIVE_ACTION = "inc_archive";

/** The status as the card and topic show it: "Force closed" for a force close (#557). */
function statusText(s: DashboardState): string {
  return s.forceClosed ? ":no_entry_sign: Force closed" : `${STATUS_EMOJI[s.status]} ${STATUS_LABEL[s.status]}`;
}

/** How many maintenance lines the card shows before "and n more". */
const MAINTENANCE_LINES_MAX = 3;

/**
 * One line per planned maintenance window that overlaps the incident (#286),
 * so "was this the maintenance?" is answered on the card. Linked to the web
 * maintenance page when the app URL is known.
 */
export function maintenanceLines(
  windows: DashboardState["maintenance"],
  appBaseUrl?: string,
): string[] {
  if (!windows?.length) return [];
  const url = appBaseUrl ? `${appBaseUrl.replace(/\/$/, "")}/maintenance` : undefined;
  const lines = windows.slice(0, MAINTENANCE_LINES_MAX).map((w) => {
    const title = sliceSafe(escapeMrkdwn(w.title), 200);
    const name = url ? `<${url}|${title.replace(/\|/g, "/")}>` : title;
    return w.in_progress
      ? `:construction: *Maintenance in progress:* ${name} (started ${slackDate(w.starts_at)})`
      : `:construction: *Recent maintenance:* ${name} (ended ${slackDate(w.ends_at)})`;
  });
  const more = windows.length - MAINTENANCE_LINES_MAX;
  if (more > 0) lines.push(`and ${more} more maintenance window${more === 1 ? "" : "s"}`);
  return lines;
}

/** Card text limit for the latest update (a section allows 3000 chars). */
/** First `max` UTF-16 units of `text`, never ending on half of an emoji (a lone
 * surrogate makes Slack reject the whole block, #673). */
export function sliceSafe(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = Math.max(0, max);
  const last = text.charCodeAt(end - 1);
  return text.slice(0, end > 0 && last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

const LATEST_UPDATE_MAX = 1500;

/** "<!date^…>" so each reader sees the time in their own time zone. */
function slackDate(iso: string): string {
  const secs = Math.floor(Date.parse(iso) / 1000);
  if (!Number.isFinite(secs)) return iso;
  return `<!date^${secs}^{date_short_pretty} at {time}|${iso}>`;
}

function latestUpdateBlocks(u: DashboardState["latestUpdate"]): unknown[] {
  if (!u?.text) return [];
  const text = u.text.length > LATEST_UPDATE_MAX ? `${sliceSafe(u.text, LATEST_UPDATE_MAX - 1)}…` : u.text;
  const meta = [u.by, u.at ? slackDate(u.at) : undefined].filter(Boolean).join(" · ");
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: `*Latest update*\n${text}` } }];
  if (meta) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: meta }] });
  return blocks;
}

/**
 * The auto-generated summary, as a small grey context block headed
 * "📝 Current summary": visibly secondary to people's own updates. Shared by
 * the pinned card and the channel post the auto-summary makes.
 */
export function currentSummaryBlock(text: string, at?: string): unknown {
  const body = text.length > LATEST_UPDATE_MAX ? `${sliceSafe(text, LATEST_UPDATE_MAX - 1)}…` : text;
  const when = at ? ` · ${slackDate(at)}` : "";
  return {
    type: "context",
    elements: [{ type: "mrkdwn", text: `:memo: *Current summary* _(auto-generated${when})_\n${body}` }],
  };
}

/** The board's "Change response" choice, if any (#366). Exported for tests. */
export function changeResponseOptions(s: Pick<DashboardState, "routingPath" | "severity">): unknown[] {
  if (s.routingPath === "internal") {
    if (needsFullResponse(s.severity)) return [];
    return [{ text: { type: "plain_text", text: `Switch to ${RESPONSE_LABEL.support_led}` }, value: `${ROUTE_ACTION_PREFIX}support` }];
  }
  return [{ text: { type: "plain_text", text: `Switch to ${RESPONSE_LABEL.full}` }, value: `${ROUTE_ACTION_PREFIX}internal` }];
}

/** Plain-text fallback (notifications, no-blocks clients). */
export function dashboardText(s: DashboardState): string {
  const roles = rolesFor(s.routingPath, s.severity)
    .map((r) => `${ROLE_LABEL[r]}: ${s.holders[r] ? `<@${s.holders[r]}>` : "unassigned"}`)
    .join(" · ");
  return `${s.incidentId} — ${escapeMrkdwn(s.name)} · ${s.forceClosed ? "Force closed" : STATUS_LABEL[s.status]} · ${SEVERITY_LABEL[s.severity]} · ${regionsMrkdwn(s.regions ?? [])} · ${roles}`;
}

/** Render the unified dashboard card. Buttons reuse existing action_ids so the
 * interactivity handler dispatches them unchanged. Resolved incidents drop the
 * action buttons (the incident is closed). */
export function dashboardBlocks(s: DashboardState): unknown[] {
  const resolved = s.status === "resolved";
  const soak = soakLine({ status: s.status, monitoring_until: s.monitoringUntil });
  const roles = rolesFor(s.routingPath, s.severity);
  const response = responseFor(s.routingPath, s.severity);
  const roleLines = roles
    .map((r) => `*${ROLE_LABEL[r]}:* ${s.holders[r] ? `<@${s.holders[r]}>` : "_unassigned_"}`)
    .join("\n");

  const blocks: unknown[] = [
    {
      type: "header",
      text: { type: "plain_text", text: sliceSafe(`${s.incidentId} · ${s.name}`, 150) },
    },
    // The response and what it means, right under the title (#366).
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `${RESPONSE_LABEL[response]}: ${RESPONSE_MEANING[response]}` }],
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Status*\n${statusText(s)}` },
        { type: "mrkdwn", text: `*Severity*\n${SEVERITY_LABEL[s.severity]}` },
        { type: "mrkdwn", text: `*Response*\n${responseLabel(s.routingPath, s.severity)}` },
        { type: "mrkdwn", text: `*Regions*\n${regionsMrkdwn(s.regions ?? [])}` },
        ...(s.components?.length
          ? [{ type: "mrkdwn", text: `*Affected components*\n${escapeMrkdwn(s.components.join(", "))}` }]
          : []),
      ],
    },
    ...(soak ? [{ type: "context", elements: [{ type: "mrkdwn", text: soak }] }] : []),
    ...(s.maintenance?.length
      ? [{ type: "context", elements: [{ type: "mrkdwn", text: maintenanceLines(s.maintenance, s.appBaseUrl).join("\n") }] }]
      : []),
    ...latestUpdateBlocks(s.latestUpdate),
    ...(s.currentSummary?.text ? [currentSummaryBlock(s.currentSummary.text, s.currentSummary.at)] : []),
    { type: "section", text: { type: "mrkdwn", text: `*Roles*\n${roleLines}` } },
    // Open pages and escalations waiting for an answer (#637); gone once answered.
    ...(!resolved && s.paging?.length
      ? [{ type: "section", block_id: "inc_dash_paging", text: { type: "mrkdwn", text: sliceSafe(`*Paging*\n${s.paging.join("\n")}`, 2900) } }]
      : []),
  ];

  if (!resolved) {
    // Role claim buttons (transfer/claim in place).
    blocks.push({
      type: "actions",
      block_id: "inc_dash_roles",
      elements: roles.map((role) => ({
        type: "button",
        text: { type: "plain_text", text: `Take ${ROLE_LABEL[role]}` },
        action_id: `${CLAIM_ACTION_PREFIX}${role}`,
        value: role,
      })),
    });
    // Incident controls (same actions as the old controls panel).
    const btn = (text: string, action_id: string, style?: "primary" | "danger") => ({
      type: "button",
      text: { type: "plain_text", text },
      action_id,
      ...(style ? { style } : {}),
    });
    blocks.push({
      type: "actions",
      block_id: "inc_dash_controls",
      elements: [
        btn("Post update", CONTROL_UPDATE_ACTION),
        btn("Change status", CONTROL_STATUS_ACTION),
        // Out of the overflow menu so they're one tap away (#582).
        btn("Escalate", CONTROL_ESCALATE_ACTION),
        // Page the on-call ladder (#641): Slack, then text and call. Asks first.
        {
          type: "button",
          text: { type: "plain_text", text: "Page on-call" },
          action_id: PAGE_ONCALL_ACTION,
          confirm: {
            title: { type: "plain_text", text: s.isDrill ? "Page the drill on-call?" : "Page Engineering on-call?" },
            text: {
              type: "mrkdwn",
              text: s.isDrill
                ? "The drill on-call gets a Slack page marked as a drill, then a text and a call if they have a number. It moves on if nobody acknowledges."
                : "Whoever is on call gets a Slack page, then a text and a call. It moves on to the next person if nobody acknowledges.",
            },
            confirm: { type: "plain_text", text: "Page" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
        btn("Change severity", CONTROL_SEVERITY_ACTION),
        // A routine, cancellable two-person step: primary, not the red danger style (#219).
        btn("Request resolve", CONTROL_RESOLVE_ACTION, "primary"),
        // The rarer controls (change response, force close) live in an overflow
        // menu so the card stays short on mobile (#219). Choosing one is mapped back to its original action id
        // by the interactivity handler (see DASH_MORE_ACTION).
        {
          type: "overflow",
          action_id: DASH_MORE_ACTION,
          options: [
            // Change response (#202, #366): Support-led is only offered at
            // SEV3; SEV1/SEV2 are always a Full response.
            ...changeResponseOptions(s),
            // One person closes an accidental incident (#557); last, as the rarest.
            // Opens a modal that says what it means.
            { text: { type: "plain_text", text: "Force close" }, value: CONTROL_FORCE_CLOSE_ACTION },
          ],
        },
      ],
    });
  }

  // A closed drill or force-closed incident can be archived from here (#624).
  if (resolved && (s.isDrill || s.forceClosed) && !s.archived) {
    blocks.push({
      type: "actions",
      block_id: "inc_dash_archive",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Archive" },
          action_id: ARCHIVE_ACTION,
          value: s.incidentId,
          confirm: {
            title: { type: "plain_text", text: "Archive this channel?" },
            text: {
              type: "mrkdwn",
              text: "The channel is archived for everyone and the incident leaves the lists. Nothing is deleted: the incident page keeps the record, and it can be unarchived there.",
            },
            confirm: { type: "plain_text", text: "Archive" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
      ],
    });
  }

  if (s.appBaseUrl) {
    const url = `${s.appBaseUrl.replace(/\/$/, "")}/incidents/${s.incidentId}`;
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `<${url}|View this incident in the dashboard ↗>` }],
    });
  }
  return blocks;
}

/** Slack's limit on a channel topic. */
export const TOPIC_MAX = 250;

/** Short role names for the one-line topic. */
const TOPIC_ROLE: Record<IncidentRole, string> = {
  engineering_lead: "Eng",
  customer_support_lead: "Support",
};

/** Cut mrkdwn to `max` chars without leaving half a `<@U…>` mention or link. */
function cutMrkdwn(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = sliceSafe(text, Math.max(0, max - 1));
  const open = cut.lastIndexOf("<");
  if (open > cut.lastIndexOf(">")) cut = cut.slice(0, open);
  const amp = cut.lastIndexOf("&");
  if (amp > cut.lastIndexOf(";")) cut = cut.slice(0, amp);
  return `${cut.trimEnd()}…`;
}

/**
 * The channel topic: one line of live status in the channel header, so anyone
 * glancing at the channel sees where the incident stands without opening the
 * pinned card. Built only from things that rarely change (status, severity,
 * leads, regions), because every topic change also posts a "set the channel
 * topic" line. The latest update is left out (#592): it changed the topic,
 * and posted that line, on every update. It's on the pinned card instead.
 */
export function topicText(s: DashboardState): string {
  const status = statusText(s);
  const sev = sevCode(s.severity);
  if (s.status === "resolved") {
    const url = s.appBaseUrl ? `${s.appBaseUrl.replace(/\/$/, "")}/incidents/${s.incidentId}` : undefined;
    // A force-closed incident never gets a post-mortem (#557), so don't promise one.
    const label = s.forceClosed ? "Details" : "Details and post-mortem";
    return cutMrkdwn([status, sev, ...(url ? [`${label}: ${url}`] : [])].join(" · "), TOPIC_MAX);
  }
  const roles = rolesFor(s.routingPath, s.severity).map(
    (r) => `${TOPIC_ROLE[r]}: ${s.holders[r] ? `<@${s.holders[r]}>` : "unassigned"}`,
  );
  return cutMrkdwn([status, sev, ...roles, regionsMrkdwn(s.regions ?? [])].join(" · "), TOPIC_MAX);
}

/** Slack hands a topic back with &, < and > escaped; compare unescaped. */
function sameTopic(a: string, b: string): boolean {
  const un = (t: string) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
  return un(a) === un(b);
}

/**
 * Set the channel topic to the incident's live status, only when it changed
 * (each change posts a line in the channel). Best-effort: never throws.
 */
async function syncTopic(slack: SlackClient, channel: string, state: DashboardState): Promise<void> {
  if (!slack.setTopic) return;
  try {
    const want = topicText(state);
    const have = slack.channelTopic ? await slack.channelTopic(channel).catch(() => undefined) : undefined;
    if (have !== undefined && sameTopic(have, want)) return;
    await slack.setTopic(channel, want);
  } catch (e) {
    console.error("channel topic update failed", state.incidentId, e instanceof Error ? e.message : e);
  }
}

/** Read the full dashboard state for an incident from D1 + role store. */
/** The card's paging lines (#637), best-effort. */
async function openPagingLines(env: Env, incidentId: string): Promise<string[]> {
  try {
    const { incidentPaging, cardPagingLines } = await import("../oncall/pagingStatus");
    return cardPagingLines(await incidentPaging(env, incidentId));
  } catch {
    return [];
  }
}

async function readState(env: Env, incidentId: string): Promise<DashboardState | undefined> {
  const db = new D1Db(env.DB);
  // The card is also refreshed from the incident's Durable Object, which never
  // passes the Worker's entry point, so load the team's region names here (#465).
  await refreshRegions(env);
  const inc = await db.get<{
    name: string;
    status: IncidentStatus;
    severity: IncidentSeverity;
    routing_path: RoutingPath;
    regions: string | null;
    components: string | null;
    created_at: string;
    resolved_at: string | null;
    latest_update: string | null;
    latest_update_by: string | null;
    latest_update_at: string | null;
    current_summary: string | null;
    current_summary_at: string | null;
    monitoring_until: string | null;
    force_closed_at: string | null;
    is_drill: number | null;
    archived_at: string | null;
  }>(
    "SELECT name, status, severity, routing_path, regions, components, created_at, resolved_at, latest_update, latest_update_by, latest_update_at, current_summary, current_summary_at, monitoring_until, force_closed_at, is_drill, archived_at FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return undefined;

  const rows = await new RoleStore(db).list(incidentId);
  const holders: Partial<Record<IncidentRole, string>> = {};
  for (const r of rows) holders[r.role] = r.slack_user_id;

  const compIds = readComponentIds(inc.components);
  const compNames = compIds.length
    ? await db.all<{ id: string; name: string }>("SELECT id, name FROM components")
    : [];
  return {
    incidentId,
    name: inc.name,
    status: inc.status,
    severity: inc.severity,
    routingPath: inc.routing_path ?? "internal",
    holders,
    appBaseUrl: env.APP_BASE_URL,
    regions: readRegions(inc.regions),
    components: compIds.map((id) => compNames.find((c) => c.id === id)?.name ?? id),
    latestUpdate: inc.latest_update
      ? { text: inc.latest_update, by: inc.latest_update_by ?? undefined, at: inc.latest_update_at ?? undefined }
      : undefined,
    // The loop stops at resolve, so the last summary predates the fix ("we're
    // investigating…"). A resolved card leaves it off (#608).
    currentSummary: inc.current_summary && inc.status !== "resolved"
      ? { text: inc.current_summary, at: inc.current_summary_at ?? undefined }
      : undefined,
    maintenance: await loadIncidentMaintenance(env, inc),
    monitoringUntil: inc.monitoring_until ?? undefined,
    forceClosed: !!inc.force_closed_at,
    isDrill: inc.is_drill === 1,
    archived: !!inc.archived_at,
    paging: inc.status === "resolved" ? [] : await openPagingLines(env, incidentId),
  };
}

async function channelAndTs(
  env: Env,
  incidentId: string,
): Promise<{ channel: string; dashboard_ts: string | null } | undefined> {
  const db = new D1Db(env.DB);
  const row = await db.get<{ channel: string; dashboard_ts: string | null }>(
    "SELECT channel, dashboard_ts FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return row ?? undefined;
}

/**
 * Post the dashboard card to a freshly-created incident channel, pin it, and
 * store its ts so later changes edit it in place. Best-effort: the caller wraps
 * this so a Slack failure never fails the declare.
 */
export async function ensureDashboard(
  env: Env,
  incidentId: string,
  channelId: string,
): Promise<void> {
  const state = await readState(env, incidentId);
  if (!state) return;
  const slack = buildSlack(env);
  const ts = await slack.postBlocks(channelId, dashboardText(state), dashboardBlocks(state));
  // Persist the ts FIRST — this is the load-bearing step that lets every later
  // change edit the card in place. Pinning is cosmetic and must never gate it
  // (e.g. a missing pins:write scope would otherwise strand dashboard_ts null
  // and make every change re-post a fresh card).
  await new D1Db(env.DB).run(
    "UPDATE incident_channels SET dashboard_ts = ? WHERE incident_id = ?",
    [ts, incidentId],
  );
  await slack.pin(channelId, ts);
  await syncTopic(slack, channelId, state);
}

/**
 * Re-render the pinned dashboard in place after a state change. If there is no
 * stored ts yet (older incident, or the initial post failed), fall back to
 * posting + pinning a fresh one. Best-effort — never let a Slack failure abort
 * the state change that triggered it.
 */
export async function refreshDashboard(env: Env, incidentId: string): Promise<void> {
  try {
    const loc = await channelAndTs(env, incidentId);
    if (!loc) return;
    const state = await readState(env, incidentId);
    if (!state) return;
    const slack = buildSlack(env);
    if (loc.dashboard_ts) {
      await slack.updateMessage(
        loc.channel,
        loc.dashboard_ts,
        dashboardText(state),
        dashboardBlocks(state),
      );
      await syncTopic(slack, loc.channel, state);
    } else {
      await ensureDashboard(env, incidentId, loc.channel);
    }
  } catch {
    /* non-fatal: the card is a mirror; the source of truth already changed */
  }
}

/**
 * Post a one-line notice in the incident's channel (e.g. a severity change), so
 * people reading the channel see the change and not only the pinned card.
 * Best-effort, like refreshDashboard.
 */
export async function announceInChannel(env: Env, incidentId: string, text: string): Promise<void> {
  try {
    const loc = await channelAndTs(env, incidentId);
    if (!loc) return;
    await buildSlack(env).postMessage(loc.channel, text);
  } catch {
    /* non-fatal */
  }
}
