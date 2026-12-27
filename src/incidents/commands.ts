/// <reference types="@cloudflare/workers-types" />
// Shared incident operations. The single path from ANY caller (Slack router or
// web API) to the Incident Durable Object, so declare/update/resolve behave
// identically regardless of surface. See docs/ARCHITECTURE.md §2.

import { parseRegions, readRegions, regionsLabel, regionsMrkdwn, type RegionId } from "./regions";
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { nextIncidentNumber, claimIncidentNumber, formatIncidentId } from "../counter";
import type { IncidentStatus } from "../status/types";
import { ROUTING_PATH_LABEL, type IncidentSeverity, type RoutingPath } from "../status/types";
import { sevCode } from "../status/severityScheme";
import type { SlackClient } from "../clients/slack";
import { escapeMrkdwn, neutralizeBroadcasts } from "../slack/escape";
import { DrillsOnlyError, isDrillsOnly, slashText } from "./drillsOnly";
import { DRILL_BANNER, drillName, inviteDrillStakeholders, isDrillModeName, isDrillIncident, isDrillName } from "./drills";
import { visibleText } from "./visibleText";
import type { ChannelResult } from "../incident";
import { NO_CHANNEL } from "./noChannel";
import { soakDurationLabel } from "./soakFormat";
import { setDeclaredField, setLatestUpdate } from "./store";
import { setClientOverride, slackClientFor } from "../clients/deps";

/** Build an internal command request for a DO stub. */
export function commandRequest(command: unknown): Request {
  return new Request("https://do/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  });
}

// One DO per incident, named by the incident id (see slack/eventRouter.ts: doId = incidentId).
export function stubForIncident(env: Env, incidentId: string): DurableObjectStub {
  return env.INCIDENT.get(env.INCIDENT.idFromName(incidentId));
}

/** Test seam: the Slack client declareIncident uses for invites + the source-channel ack. */
export function __setDeclareSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("declare", f);
}
export async function buildDeclareSlack(env: Env): Promise<SlackClient> {
  return slackClientFor("declare", env);
}

/** Who declared and where from, when the declare came from a person in Slack/web. */
export interface DeclareOrigin {
  /** Slack user id of the declarer. Invited into the new channel. A `web:` prefix is stripped. */
  declaredBy?: string;
  /** Ready-made label for a declarer with no Slack id (an MCP agent), used when a repeat declare is folded in (#686). */
  declarerLabel?: string;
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
  /** Null when the incident is open but Slack couldn't create its channel (#685). */
  channelId: string | null;
  /**
   * Set when nothing new was opened: an open incident with the same title was
   * declared moments earlier, and incidentId/channelId point at it (#147).
   */
  duplicate?: {
    declaredAgoMs: number;
    notice: string;
    severityNote?: string;
    currentSeverity?: IncidentSeverity;
    /** What else this declare gave that the open incident doesn't have (#690). */
    notSaved?: NotSaved;
    /** notSaved in words, for the declarer. */
    notSavedNote?: string;
    /** This repeat created the channel Slack couldn't create the first time (#685). */
    channelCreated?: true;
  };
}

/** Details of a repeat declare that weren't applied to the open incident (#690). */
export interface NotSaved {
  description?: true;
  regions?: { asked: RegionId[]; current: RegionId[] };
  routingPath?: { asked: RoutingPath; current: RoutingPath };
}

/**
 * Compare a repeat declare with the open incident it is folded into. Only what
 * was given and differs counts, so a plain retry of the same declare reports
 * nothing and nobody is asked to post the same description twice.
 */
async function findNotSaved(
  db: D1Db,
  incidentId: string,
  given: { body?: string; regions: RegionId[]; routingPath?: RoutingPath },
): Promise<NotSaved | undefined> {
  const out: NotSaved = {};
  if (given.body) {
    const saved = await db.get("SELECT 1 FROM incident_updates WHERE incident_id = ? AND body = ? LIMIT 1", [incidentId, given.body]);
    if (!saved) out.description = true;
  }
  if (given.regions.length > 0 || given.routingPath) {
    const inc = await db.get<{ regions: string | null; routing_path: RoutingPath | null }>(
      "SELECT regions, routing_path FROM incidents WHERE id = ?",
      [incidentId],
    );
    const regions = readRegions(inc?.regions);
    if (given.regions.length > 0 && regions.join(",") !== given.regions.join(",")) {
      out.regions = { asked: given.regions, current: regions };
    }
    const path = inc?.routing_path ?? "internal";
    if (given.routingPath && given.routingPath !== path) out.routingPath = { asked: given.routingPath, current: path };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** notSaved in words: "Your …" for the declarer, "Their …" for the incident channel. */
function notSavedText(n: NotSaved, whose: "Your" | "Their", regionText: (r: readonly RegionId[]) => string): string {
  return [
    n.description
      ? `${whose} description wasn't saved; ${whose === "Your" ? "post it as an update if it adds something" : "ask them if it adds something"}.`
      : "",
    n.regions ? `${whose} affected regions (${regionText(n.regions.asked)}) weren't applied; it is set to ${regionText(n.regions.current)}.` : "",
    n.routingPath
      ? `${whose} response choice (${ROUTING_PATH_LABEL[n.routingPath.asked]}) wasn't applied; it was declared as ${ROUTING_PATH_LABEL[n.routingPath.current]}.`
      : "",
  ].filter(Boolean).join(" ");
}

/**
 * What to tell the declarer when the incident is open but has no Slack channel
 * (#685). Undefined when it has one. Shared by the web, Slack and the MCP tools.
 */
export function noChannelWarning(result: DeclareResult): { warning: "slack_channel_failed"; message: string } | undefined {
  if (result.channelId) return undefined;
  return {
    warning: "slack_channel_failed",
    message:
      `${result.incidentId} is open, but Slack couldn't create its channel. ` +
      "Updates and resolving work from the web page. To try the channel again, declare the same title within 10 minutes.",
  };
}

/**
 * Set up a channel that was just created: map it to the incident, post the
 * pinned card and invite the standing stakeholders (the drill ones for a drill).
 */
async function setUpChannel(env: Env, incidentId: string, channelId: string, name: string, drill: boolean): Promise<void> {
  await new D1Db(env.DB).run(
    "INSERT INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)",
    [channelId, incidentId, incidentId],
  );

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
  try {
    if (drill) {
      const slack = await buildDeclareSlack(env);
      if (isDrillModeName(name)) await slack.postMessage(channelId, slashText(env, DRILL_BANNER)).catch(() => {});
      await inviteDrillStakeholders(slack, env, channelId);
    } else {
      const { inviteStakeholdersToChannel } = await import("../stakeholders/service");
      await inviteStakeholdersToChannel(env, channelId);
    }
  } catch {
    /* non-fatal: stakeholders can still be invited manually */
  }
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
  // Zero-width characters at the ends are not part of the title (#486).
  name = visibleText(name);
  // A body with nothing visible is no body: no ":rotating_light:" post and no
  // invisible first timeline update, whichever door declared (#505).
  body = visibleText(body) || undefined;
  if (origin.drill) name = drillName(name);
  // Drills-only mode (#547): every door ends here, so this is where a real
  // incident is refused. A drill (by flag, name tag or the practice API) passes.
  if (isDrillsOnly(env) && !isDrillName(name) && origin.practice !== true) throw new DrillsOnlyError();
  // Sequential, human-meaningful id: "INC-1", "INC-2", … The counter DO is the
  // single serialization point so concurrent declares get distinct numbers.
  // With dedupe it is also where two declares of the same title meet: the
  // second gets the first one's number back instead of a new one.
  let incidentId: string;
  if (origin.dedupe) {
    let claim = await claimIncidentNumber(env.INCIDENT_COUNTER, name);
    // Each pass either folds into a live incident or replaces a resolved one.
    // Replacing is conditional on the title still pointing at that resolved
    // number, so two people re-declaring at once end up in one incident (#679).
    for (let pass = 0; claim.duplicate && pass < 5; pass++) {
      const existing = formatIncidentId(claim.value);
      const folded = await foldIntoExisting(env, existing, name, claim.at ?? Date.now(), origin, { severity, body, routingPath });
      if (folded) return folded;
      // The earlier one is already resolved: this is a new incident.
      claim = await claimIncidentNumber(env.INCIDENT_COUNTER, name, { replace: claim.value });
    }
    incidentId = formatIncidentId(claim.value);
  } else {
    incidentId = formatIncidentId(await nextIncidentNumber(env.INCIDENT_COUNTER));
  }
  const stub = stubForIncident(env, incidentId);
  // "[E2E] …" / "[DRILL] …" names and practice-API declares are practice runs:
  // flagged in the insert itself, so they never count as real (#685).
  const drill = isDrillName(name) || origin.practice === true;

  const res = await stub.fetch(
    // The channel name pattern comes from the Worker's env (#618): the DO names the channel.
    commandRequest({ cmd: "declare", name, body, id: incidentId, severity, routingPath, channelNamePattern: env.CHANNEL_NAME_PATTERN, drill }),
  );
  const { channelId } = (await res.json()) as ChannelResult;

  // Affected regions, before the dashboard is posted so the card shows them.
  const regions = parseRegions(origin.regions);
  if (regions.length > 0) {
    await setDeclaredField(env, incidentId, "regions", JSON.stringify(regions));
  }
  // The incident is open either way. Without a channel there is nothing to pin
  // or invite to; say so where it was declared (#685).
  if (!channelId) {
    const failed: DeclareResult = { incidentId, channelId: null };
    await tellNoChannel(env, failed, origin);
    return failed;
  }
  await setUpChannel(env, incidentId, channelId, name, drill);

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

/** Say in the channel an incident was declared from that it has no channel of its own (#685). Best-effort. */
async function tellNoChannel(env: Env, result: DeclareResult, origin: DeclareOrigin, extra = ""): Promise<void> {
  const note = noChannelWarning(result);
  if (!note || !origin.sourceChannel) return;
  try {
    const declarer = slackUserId(origin.declaredBy);
    const slack = await buildDeclareSlack(env);
    await slack.postMessage(origin.sourceChannel, `:warning: ${declarer ? `<@${declarer}> ` : ""}${note.message}${extra ? ` ${extra}` : ""}${incidentPageLink(env, result.incidentId)}`);
  } catch {
    /* non-fatal: Slack is what failed in the first place */
  }
}

/** " <url|Open the incident page>", or "" when the site's address isn't set. */
export function incidentPageLink(env: Env, incidentId: string): string {
  const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
  return base ? ` <${base}/incidents/${incidentId}|Open the incident page>` : "";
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
 * people pressed declare together), waits briefly for its channel. When Slack
 * couldn't create that channel at the time, it is created now (#685).
 */
async function foldIntoExisting(
  env: Env,
  incidentId: string,
  name: string,
  declaredAt: number,
  origin: DeclareOrigin,
  given: { severity?: IncidentSeverity; body?: string; routingPath?: RoutingPath } = {},
): Promise<DeclareResult | undefined> {
  const chosenSeverity = given.severity;
  const db = new D1Db(env.DB);
  let channelId: string | undefined;
  let channelMissing = false;
  let channelCreated: true | undefined;
  let currentSeverity: string | null = null;
  for (let i = 0; i < 20; i++) {
    const inc = await db.get<{ status: string; severity: string | null }>(
      "SELECT status, severity FROM incidents WHERE id = ?",
      [incidentId],
    );
    if (inc?.status === "resolved") return undefined;
    currentSeverity = inc?.severity ?? null;
    const row = await db.get<{ channel: string }>(
      "SELECT channel FROM incident_channels WHERE incident_id = ?",
      [incidentId],
    );
    if (row?.channel) {
      channelId = row.channel;
      break;
    }
    if (inc) {
      const res = await stubForIncident(env, incidentId).fetch(
        commandRequest({ cmd: "ensureChannel", channelNamePattern: env.CHANNEL_NAME_PATTERN }),
      );
      const ensured = (await res.json()) as (ChannelResult & { created?: boolean }) | null;
      if (ensured?.created && ensured.channelId) {
        channelId = ensured.channelId;
        channelCreated = true;
        await setUpChannel(env, incidentId, channelId, name, await isDrillIncident(env, incidentId));
        await (await buildDeclareSlack(env))
          .postMessage(channelId, "Slack couldn't create this channel when the incident was declared, so anything posted before now is only on the incident page.")
          .catch(() => {});
        break;
      }
      // Slack still can't: it is the same open incident, so don't open another.
      if (ensured && !ensured.channelId) {
        channelMissing = true;
        break;
      }
    }
    // The incident row is written within moments of the first declare, and its
    // channel a few seconds later. No row after that means it was purged (a
    // practice cleanup), so open a new incident; a row with no channel yet is
    // still being set up, so keep waiting for it.
    if (!inc && Date.now() - declaredAt > 2_000) return undefined;
    await new Promise((r) => setTimeout(r, 250));
  }
  const ago = agoText(Date.now() - declaredAt);
  if (!channelId && !channelMissing) return undefined;

  // A different severity chosen on the repeat declare is not applied, but say so (#680).
  const differs =
    chosenSeverity !== undefined && currentSeverity !== null && sevCode(chosenSeverity) !== sevCode(currentSeverity);
  const severityNote = differs
    ? `You chose ${sevCode(chosenSeverity)}, but it is ${sevCode(currentSeverity)}; change the severity ${channelMissing ? "on the incident page" : "in the channel"} if that's right.`
    : "";
  const sevNote = differs
    ? `They chose ${sevCode(chosenSeverity)}; this incident is ${sevCode(currentSeverity)}. Change the severity if that's right.`
    : "";
  // Likewise a description, regions or response that the open incident doesn't have (#690).
  const notSaved = await findNotSaved(db, incidentId, {
    body: given.body,
    regions: parseRegions(origin.regions),
    routingPath: given.routingPath,
  });
  const notSavedInfo = notSaved ? { notSaved, notSavedNote: notSavedText(notSaved, "Your", regionsLabel) } : {};
  const channelNote = [sevNote, notSaved ? notSavedText(notSaved, "Their", regionsMrkdwn) : ""].filter(Boolean).join(" ");
  if (!channelId) {
    // Still no channel (#685): same incident, said where it was declared.
    const folded: DeclareResult = { incidentId, channelId: null };
    await tellNoChannel(env, folded, origin, severityNote);
    return {
      ...folded,
      duplicate: {
        declaredAgoMs: Date.now() - declaredAt,
        notice: noChannelWarning(folded)!.message,
        severityNote: severityNote || undefined,
        currentSeverity: (currentSeverity ?? undefined) as IncidentSeverity | undefined,
        ...notSavedInfo,
      },
    };
  }
  const where = `<#${channelId}>`;
  const notice =
    `*${incidentId}* with this title was declared ${ago}, so I didn't open a second incident. ` +
    `Follow along in ${where}. To declare a separate incident, use a different title.` +
    (severityNote ? ` ${severityNote}` : "");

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
    const who = declarer ? `<@${declarer}>` : origin.declarerLabel ?? "Someone";
    await slack
      .postMessage(channelId, `${who} also declared "${escapeMrkdwn(name)}", so it was folded into this incident.${channelNote ? ` ${channelNote}` : ""}`)
      .catch(() => {});
  }
  return {
    incidentId,
    channelId,
    duplicate: {
      declaredAgoMs: Date.now() - declaredAt,
      notice,
      severityNote: severityNote || undefined,
      currentSeverity: (currentSeverity ?? undefined) as IncidentSeverity | undefined,
      ...notSavedInfo,
      ...(channelCreated ? { channelCreated } : {}),
    },
  };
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
  return (await postIncidentUpdateWithResult(env, incidentId, body, status, opts)).ok;
}

/** What happened to an update: saved or not, and whether the channel post failed. */
export interface UpdateResult {
  /** False only when the incident is resolved (nothing was written). */
  ok: boolean;
  /**
   * Set when the update was saved but couldn't be posted to the incident's
   * channel (e.g. the channel was archived) (#452).
   */
  slackError?: string;
}

/**
 * What to tell the caller when an update was saved but isn't in the incident's
 * channel, so nobody retries and posts it twice (#452). Shared by the web API
 * and the MCP tools (#581). Undefined when the post went through.
 */
export function slackPostWarning(result: UpdateResult): { warning: "slack_post_failed"; message: string } | undefined {
  if (!result.slackError) return undefined;
  return {
    warning: "slack_post_failed",
    message: result.slackError === NO_CHANNEL
      ? "Update saved. This incident has no Slack channel, so it only shows on the incident page. Don't post it again."
      : /is_archived|channel_not_found/.test(result.slackError)
      ? "Update saved, but it couldn't be posted to the incident's Slack channel: the channel is archived or gone. Don't post it again."
      : "Update saved, but it couldn't be posted to the incident's Slack channel. Don't post it again.",
  };
}

/** postIncidentUpdate, also saying whether the channel post failed (#452). */
export async function postIncidentUpdateWithResult(
  env: Env,
  incidentId: string,
  body: string,
  status?: IncidentStatus,
  opts: { by?: string; /** Monitoring check-back, nominal ms (#280). */ soakMs?: number } = {},
): Promise<UpdateResult> {
  const latest = latestUpdateParts(body, opts.by);
  const soakMs = status === "monitoring" ? opts.soakMs : undefined;
  // A status change is announced as one (#224): "Status changed from
  // Identified to Monitoring by @x: note", not the bare note, which read as
  // the bot parroting the text back with no sign the status had changed.
  const stub = stubForIncident(env, incidentId);
  // The previous status is read inside the incident's exclusive section (#636),
  // so three simultaneous changes each announce the status the last one left.
  const statusNotice = status ? { by: latest.by, note: latest.text, soakMs } : undefined;
  const res = await stub.fetch(commandRequest({ cmd: "postUpdate", body, status, statusNotice, requireOpen: true }));
  const out = (await res.json()) as { ok: boolean; slackError?: string; prevStatus?: IncidentStatus };
  if (!out.ok) return { ok: false };
  const prevStatus = out.prevStatus;
  if (latest.text) {
    // The pinned card shows the latest human update, who wrote it and when (#224).
    try {
      // Defused like the channel post: the card is user text too.
      await setLatestUpdate(env, incidentId, neutralizeBroadcasts(latest.text), latest.by ?? null);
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
  if (status && status !== "resolved" && prevStatus !== status) {
    // A pending resolve request was made against the incident as it was then;
    // a status change since (e.g. back to Investigating) makes it stale, so it
    // must not be confirmable any more. Re-stating the current status with a
    // note is just an update and keeps the request (#489). If the previous
    // status couldn't be read, cancel to stay on the safe side.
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
  return out.slackError ? { ok: true, slackError: out.slackError } : { ok: true };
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
      ? `\n:alarm_clock: I'll check back in ${soakDurationLabel(soakMs)}: resolve, or extend.`
      : "";
  // No "Pinned incident summary updated." line (#596): it was on every status
  // change and only added noise; the pinned card still updates.
  return `${STATUS_NOTICE_EMOJI[next]} ${change}${who}${text}${soak}`;
}

function statusLabel(status: IncidentStatus): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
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
