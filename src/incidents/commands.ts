/// <reference types="@cloudflare/workers-types" />
// Shared incident operations. The single path from ANY caller (Slack router or
// web API) to the Incident Durable Object, so declare/update/resolve behave
// identically regardless of surface. See docs/ARCHITECTURE.md §2.

import { parseRegions, type RegionId } from "../regions";
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { nextIncidentNumber, claimIncidentNumber, formatIncidentId } from "../counter";
import type { IncidentStatus } from "../status/types";
import type { IncidentSeverity, RoutingPath } from "../status/types";
import type { SlackClient } from "../clients/slack";
import { escapeMrkdwn, neutralizeBroadcasts, type ChangeBy } from "../slack/escape";
import { DRILL_BANNER, drillName, inviteDrillStakeholders, isDrillModeName, isDrillName, markDrill } from "./drills";
import { soakDurationLabel } from "./soakFormat";

/** Build an internal command request for a DO stub. */
export function commandRequest(command: unknown): Request {
  return new Request("https://do/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  });
}

// One DO per incident, named by the incident id (see router.ts: doId = incidentId).
function stubForIncident(env: Env, incidentId: string): DurableObjectStub {
  return env.INCIDENT.get(env.INCIDENT.idFromName(incidentId));
}

let declareSlackOverride: ((env: Env) => SlackClient) | undefined;
/** Test seam: the Slack client declareIncident uses for invites + the source-channel ack. */
export function __setDeclareSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  declareSlackOverride = f;
}
export async function buildDeclareSlack(env: Env): Promise<SlackClient> {
  if (declareSlackOverride) return declareSlackOverride(env);
  if (env.AUTH_MODE === "bypass") {
    const { FakeSlackClient } = await import("../clients/fakeSlack");
    return new FakeSlackClient(true);
  }
  const { WebApiSlackClient } = await import("../clients/slack");
  return new WebApiSlackClient(env.SLACK_BOT_TOKEN);
}

/** Who declared and where from, when the declare came from a person in Slack/web. */
export interface DeclareOrigin {
  /** Slack user id of the declarer. Invited into the new channel. A `web:` prefix is stripped. */
  declaredBy?: string;
  /** Channel the declare was typed in. Gets a one-line pointer to the new incident channel. */
  sourceChannel?: string;
  /** Affected regions ([] or omitted = all regions). */
  regions?: RegionId[];
  /**
   * Fold a repeat of a recent open incident's title into that incident instead
   * of opening a second one (#147). Set by the human and agent paths; alerts
   * and the practice API keep their own rules.
   */
  dedupe?: boolean;
  /**
   * Declare as a drill (#317): named "[DRILL] …", kept out of reporting, and
   * only the drill teams are invited or paged.
   */
  drill?: boolean;
  /**
   * A practice-API declare: a drill under its given name. Flagged before anyone
   * is invited, so it gets the drill teams too.
   */
  practice?: boolean;
}

/** Strip a `web:` actor prefix and reject anything that isn't a Slack user id. */
function slackUserId(actor: string | undefined): string | undefined {
  const id = actor?.replace(/^web:/, "");
  return id && /^[UW][A-Z0-9]{6,}$/.test(id) ? id : undefined;
}

export interface DeclareResult {
  incidentId: string;
  channelId: string;
  /**
   * Set when nothing new was opened: an open incident with the same title was
   * declared moments earlier, and incidentId/channelId point at it (#147).
   */
  duplicate?: { declaredAgoMs: number; notice: string };
}

/**
 * Declare a new incident: mint an id, drive the DO to open it + create its Slack
 * channel + arm the alarm, then record the channel->DO mapping so later Slack
 * messages in that channel route back to the same DO.
 */
export async function declareIncident(
  env: Env,
  name: string,
  body?: string,
  severity?: IncidentSeverity,
  routingPath?: RoutingPath,
  origin: DeclareOrigin = {},
): Promise<DeclareResult> {
  if (origin.drill) name = drillName(name);
  // Sequential, human-meaningful id: "INC-1", "INC-2", … The counter DO is the
  // single serialization point so concurrent declares get distinct numbers.
  // With dedupe it is also where two declares of the same title meet: the
  // second gets the first one's number back instead of a new one.
  let incidentId: string;
  if (origin.dedupe) {
    let claim = await claimIncidentNumber(env.INCIDENT_COUNTER, name);
    if (claim.duplicate) {
      const existing = formatIncidentId(claim.value);
      const folded = await foldIntoExisting(env, existing, name, claim.at ?? Date.now(), origin);
      if (folded) return folded;
      // The earlier one is already resolved: this is a new incident.
      claim = await claimIncidentNumber(env.INCIDENT_COUNTER, name, { force: true });
    }
    incidentId = formatIncidentId(claim.value);
  } else {
    incidentId = formatIncidentId(await nextIncidentNumber(env.INCIDENT_COUNTER));
  }
  const stub = stubForIncident(env, incidentId);

  const res = await stub.fetch(
    commandRequest({ cmd: "declare", name, body, id: incidentId, severity, routingPath }),
  );
  const { channelId } = (await res.json()) as { channelId: string };

  await new D1Db(env.DB).run(
    "INSERT INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)",
    [channelId, incidentId, incidentId],
  );
  // Affected regions, before the dashboard is posted so the card shows them.
  const regions = parseRegions(origin.regions);
  if (regions.length > 0) {
    await new D1Db(env.DB).run("UPDATE incidents SET regions = ? WHERE id = ?", [JSON.stringify(regions), incidentId]);
  }
  // "[E2E] …" / "[DRILL] …" names are practice runs: keep them out of analytics.
  if (isDrillName(name)) await markDrill(env, incidentId);

  // Post the ONE pinned incident "dashboard" — status · severity · roles ·
  // action buttons, all in a single message pinned to the channel and edited in
  // place on every later change (see incidents/dashboard.ts). This replaces the
  // separate roles + controls panels that used to be re-posted on each change.
  // Best-effort; lazy import avoids a module cycle.
  try {
    const { ensureDashboard } = await import("./dashboard");
    await ensureDashboard(env, incidentId, channelId);
  } catch {
    /* non-fatal: the dashboard can be re-posted later */
  }

  // Invite every standing stakeholder to the new channel. Best-effort — a
  // Slack failure must not fail the declare. Opting in from the Home tab once
  // covers all future incidents. Lazy import avoids a module cycle.
  // A drill invites the Drill Stakeholders team instead, never the real one (#317).
  const drill = isDrillName(name) || origin.practice === true;
  if (origin.practice) await markDrill(env, incidentId);
  try {
    if (drill) {
      const slack = await buildDeclareSlack(env);
      if (isDrillModeName(name)) await slack.postMessage(channelId, DRILL_BANNER).catch(() => {});
      await inviteDrillStakeholders(slack, env, channelId);
    } else {
      const { inviteStakeholdersToChannel } = await import("../stakeholders/service");
      await inviteStakeholdersToChannel(env, channelId);
    }
  } catch {
    /* non-fatal: stakeholders can still be invited manually */
  }

  // Bring the declarer into the channel they just created, and leave a pointer
  // in the channel they declared from so people watching it can follow along.
  // Both best-effort: neither may fail the declare.
  const declarer = slackUserId(origin.declaredBy);
  if (declarer || (origin.sourceChannel && origin.sourceChannel !== channelId)) {
    let slack: SlackClient | undefined;
    try {
      slack = await buildDeclareSlack(env);
    } catch {
      /* non-fatal */
    }
    if (slack && declarer) {
      try {
        await slack.inviteToChannel(channelId, [declarer]);
      } catch {
        /* non-fatal: they can join from the source-channel pointer */
      }
    }
    if (slack && origin.sourceChannel && origin.sourceChannel !== channelId) {
      const who = declarer ? `<@${declarer}> declared` : "Declared";
      try {
        await slack.postMessage(
          origin.sourceChannel,
          isDrillModeName(name)
            ? `:test_tube: ${declarer ? `<@${declarer}> started` : "Started"} a drill, *${incidentId}*: ${escapeMrkdwn(name)}. This is practice, not a real incident. It runs in <#${channelId}>.`
            : `:rotating_light: ${who} *${incidentId}*: ${escapeMrkdwn(name)}. Follow along in <#${channelId}>.`,
        );
      } catch {
        /* non-fatal: e.g. the bot can't post in the source channel */
      }
    }
  }

  return { incidentId, channelId };
}

/** "3 seconds ago", "2 minutes ago". */
export function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"} ago`;
  const m = Math.round(s / 60);
  return `${m} minute${m === 1 ? "" : "s"} ago`;
}

/**
 * A second declare of a title that was declared moments ago: point the
 * declarer at the incident that already exists instead of opening another
 * channel (#147). Returns undefined when that incident is resolved, so the
 * caller opens a new one. When the first declare is still being set up (both
 * people pressed declare together), waits briefly for its channel.
 */
async function foldIntoExisting(
  env: Env,
  incidentId: string,
  name: string,
  declaredAt: number,
  origin: DeclareOrigin,
): Promise<DeclareResult | undefined> {
  const db = new D1Db(env.DB);
  let channelId: string | undefined;
  for (let i = 0; i < 20; i++) {
    const inc = await db.get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
    if (inc?.status === "resolved") return undefined;
    const row = await db.get<{ channel: string }>(
      "SELECT channel FROM incident_channels WHERE incident_id = ?",
      [incidentId],
    );
    if (row?.channel) {
      channelId = row.channel;
      break;
    }
    // The incident row is written within moments of the first declare, and its
    // channel a few seconds later. No row after that means it was purged (a
    // practice cleanup), so open a new incident; a row with no channel yet is
    // still being set up, so keep waiting for it.
    if (!inc && Date.now() - declaredAt > 2_000) return undefined;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!channelId) return undefined;

  const ago = agoText(Date.now() - declaredAt);
  const where = `<#${channelId}>`;
  const notice =
    `*${incidentId}* with this title was declared ${ago}, so I didn't open a second incident. ` +
    `Follow along in ${where}. To declare a separate incident, use a different title.`;

  const declarer = slackUserId(origin.declaredBy);
  let slack: SlackClient | undefined;
  try {
    slack = await buildDeclareSlack(env);
  } catch {
    /* non-fatal */
  }
  if (slack) {
    if (declarer) {
      await slack.inviteToChannel(channelId, [declarer]).catch(() => {});
    }
    if (origin.sourceChannel && origin.sourceChannel !== channelId) {
      const who = declarer ? `<@${declarer}> ` : "";
      await slack
        .postMessage(origin.sourceChannel, `:information_source: ${who}${notice}`)
        .catch(() => {});
    }
    // Tell the people already in the incident that someone else saw it too.
    const who = declarer ? `<@${declarer}>` : "Someone";
    await slack
      .postMessage(channelId, `${who} also declared "${escapeMrkdwn(name)}", so it was folded into this incident.`)
      .catch(() => {});
  }
  return { incidentId, channelId, duplicate: { declaredAgoMs: Date.now() - declaredAt, notice } };
}

/**
 * Append an explicit update to an incident (optionally advancing its status),
 * only while it is open. The check and the write are serialized with resolve
 * inside the incident's DO, so a late update can't reopen or edit a resolved
 * incident. Returns false (with no side effects) when the incident is resolved.
 * Every human and agent path goes through here.
 */
export async function postIncidentUpdate(
  env: Env,
  incidentId: string,
  body: string,
  status?: IncidentStatus,
  opts: { by?: string; /** Monitoring check-back, nominal ms (#280). */ soakMs?: number } = {},
): Promise<boolean> {
  const latest = latestUpdateParts(body, opts.by);
  const soakMs = status === "monitoring" ? opts.soakMs : undefined;
  // A status change is announced as one (#224): "Status changed from
  // Identified to Monitoring by @x: note", not the bare note, which read as
  // the bot parroting the text back with no sign the status had changed.
  let announce: string | undefined;
  if (status) {
    const prev = await new D1Db(env.DB)
      .get<{ status: IncidentStatus }>("SELECT status FROM incidents WHERE id = ?", [incidentId])
      .catch(() => undefined);
    announce = statusChangeNotice(prev?.status, status, latest.by, latest.text, soakMs);
  }
  const stub = stubForIncident(env, incidentId);
  const res = await stub.fetch(commandRequest({ cmd: "postUpdate", body, status, announce, requireOpen: true }));
  const out = (await res.json()) as { ok: boolean };
  if (!out.ok) return false;
  if (latest.text) {
    // The pinned card shows the latest human update, who wrote it and when (#224).
    try {
      await new D1Db(env.DB).run(
        "UPDATE incidents SET latest_update = ?, latest_update_by = ?, latest_update_at = ? WHERE id = ?",
        // Defused like the channel post: the card is user text too.
        [neutralizeBroadcasts(latest.text), latest.by ?? null, new Date().toISOString(), incidentId],
      );
    } catch {
      /* non-fatal: the update itself is recorded */
    }
  }
  if (status) {
    // A check-back time starts a soak; leaving Monitoring ends one (#280).
    try {
      const { applySoakOnStatus } = await import("./soak");
      await applySoakOnStatus(env, incidentId, status, soakMs);
    } catch {
      /* non-fatal: without it the incident is simply reminded as usual */
    }
  }
  if (status && status !== "resolved") {
    // A pending resolve request was made against the incident as it was then;
    // a status change since (e.g. back to Investigating) makes it stale, so it
    // must not be confirmable any more.
    try {
      const { cancelResolveRequest } = await import("./jointResolve");
      await cancelResolveRequest(env, incidentId, { status: statusLabel(status) });
    } catch {
      /* non-fatal */
    }
  }
  try {
    const { refreshDashboard } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
  } catch {
    /* non-fatal */
  }
  return true;
}

/**
 * Split an update body into the text shown on the pinned card and its author.
 * "<@U1>: rolling back" → by <@U1>, text "rolling back". A status change with
 * no note (the default body) has no text of its own.
 */
export function latestUpdateParts(body: string, by?: string): { text?: string; by?: string } {
  const trimmed = body.trim();
  const dflt = trimmed.match(/^Status set to \*\w+\* by (.+)\.$/i);
  if (dflt) return { by: by ?? dflt[1] };
  const m = trimmed.match(/^<@([A-Z0-9_]+)>:\s*([\s\S]*)$/i);
  if (m) return { text: m[2].trim() || undefined, by: `<@${m[1]}>` };
  return { text: trimmed || undefined, by };
}

const STATUS_NOTICE_EMOJI: Record<IncidentStatus, string> = {
  investigating: ":mag:",
  identified: ":wrench:",
  monitoring: ":eyes:",
  resolved: ":white_check_mark:",
};

/** The channel notice for a status change (#224). */
export function statusChangeNotice(
  prev: IncidentStatus | undefined,
  next: IncidentStatus,
  by: string | undefined,
  note: string | undefined,
  soakMs?: number,
): string {
  const change =
    prev && prev !== next
      ? `Status changed from ${statusLabel(prev)} to *${statusLabel(next)}*`
      : `Status set to *${statusLabel(next)}*`;
  const who = by ? ` by ${by}` : "";
  const text = note ? `: ${note}` : ".";
  // A soak (#280): say when the bot will check back, and that it will stay quiet until then.
  const soak =
    next === "monitoring" && soakMs
      ? `\n:alarm_clock: Checking back in ${soakDurationLabel(soakMs)}. Update reminders are paused until then.`
      : "";
  return `${STATUS_NOTICE_EMOJI[next]} ${change}${who}${text}${soak}\n_:pushpin: Pinned incident summary updated._`;
}

function statusLabel(status: IncidentStatus): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

/** Agent path: change severity only if the incident is still open (serialized with resolve). */
/** Alias kept for the agent (MCP) path. */
export const postIncidentUpdateIfOpen = postIncidentUpdate;

export async function setSeverityIfOpen(
  env: Env,
  incidentId: string,
  severity: IncidentSeverity,
  /** Name of the agent making the change, named in the channel notice and timeline. */
  agent?: ChangeBy,
): Promise<"ok" | "resolved" | "not_found"> {
  const stub = stubForIncident(env, incidentId);
  const res = await stub.fetch(commandRequest({ cmd: "setSeverityIfOpen", severity, agent }));
  const out = (await res.json()) as { ok: boolean; reason?: "resolved" | "not_found" };
  return out.ok ? "ok" : (out.reason ?? "not_found");
}

/** Set affected regions only while the incident is open, serialized with resolve in its DO. */
export async function setRegionsIfOpen(
  env: Env,
  incidentId: string,
  regions: RegionId[],
  /** Name of the agent making the change, named in the channel notice and timeline. */
  agent?: ChangeBy,
): Promise<"ok" | "resolved" | "not_found"> {
  const stub = stubForIncident(env, incidentId);
  const res = await stub.fetch(commandRequest({ cmd: "setRegionsIfOpen", regions, agent }));
  const out = (await res.json()) as { ok: boolean; reason?: "resolved" | "not_found" };
  return out.ok ? "ok" : (out.reason ?? "not_found");
}

/** Trigger an on-demand summary (conversational "@bot update please" / "summarize"). */
export async function summarizeIncidentNow(
  env: Env,
  incidentId: string,
): Promise<void> {
  const stub = stubForIncident(env, incidentId);
  await stub.fetch(commandRequest({ cmd: "summarize" }));
}

/** Resolve an incident with an optional closing note, then auto-draft its post-mortem. */
export async function resolveIncident(
  env: Env,
  incidentId: string,
  body?: string,
): Promise<void> {
  const stub = stubForIncident(env, incidentId);
  const res = await stub.fetch(commandRequest({ cmd: "resolve", body }));
  const out = (await res.json().catch(() => ({}))) as { already?: boolean };
  // Already resolved (a duplicate confirm): the first resolve did the follow-up work.
  if (out.already) return;

  // Refresh the pinned dashboard: it now shows Resolved and drops the buttons.
  try {
    const { refreshDashboard } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
  } catch {
    /* non-fatal */
  }

  // Auto-draft a post-mortem from the (now complete) timeline. Best-effort: a
  // draft failure must never fail the resolve itself. Imported lazily to avoid
  // a module cycle (service -> store -> sink types). A draft someone started
  // while the incident was open is kept; only its gaps are filled (#292).
  try {
    const { generatePostmortemDraft } = await import("../postmortem/service");
    await generatePostmortemDraft(env, incidentId, { keepExisting: true });
  } catch {
    /* non-fatal: the post-mortem can be generated later from the UI */
  }

  // Ask the channel whether to publish the draft (✅ publish / ❌ keep as draft).
  try {
    const { suggestPostmortemPublish } = await import("../postmortem/suggest");
    await suggestPostmortemPublish(env, await buildDeclareSlack(env), incidentId);
  } catch {
    /* non-fatal: the draft can still be published from the web UI */
  }
}
