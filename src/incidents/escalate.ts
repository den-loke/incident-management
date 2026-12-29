// Escalating a person into an incident (#279). One place for the three entry
// points (@bot, /incident escalate, the control modal) so that:
//   1. "escalated" is only announced when the DM was actually delivered;
//      otherwise the channel says it failed and to try someone else;
//   2. the target joining the channel, posting in it or claiming a role is
//      recorded as an acknowledgement, and the channel sees "X acknowledged";
//      someone who is already in the channel when escalated counts as
//      acknowledged at once ("is already here"), with no nudge later (#459);
//   3. if nobody acknowledges within a short window (by severity), the channel
//      gets one note naming who is on call next (sweepEscalationNudges).

import type { Env } from "../env";
import type { SlackClient } from "../clients/slack";
import { D1Db } from "../status/d1";
import { auditSlack, auditSystem } from "../audit/log";
import { scaledDurationMs } from "../timeScale";
import { neutralizeBroadcasts } from "../slack/escape";
import { elapsedLabel } from "./reminders";
import { onCallFor } from "./drillPolicy";
import { isDrillIncident } from "./drills";

/** An escalation is only acknowledged by a join/post within this long. */
export const ESCALATE_ACK_WINDOW_MS = 60 * 60_000;

export interface EscalateArgs {
  incidentId: string;
  channelId: string;
  from: string;
  target: string;
  /** Pre-formatted reason suffix, e.g. `: “need eyes”` or `.` */
  reason: string;
  via: string;
  /** Also text and call them (#641), the Escalate form's tick box. Off = Slack only. */
  phone?: boolean;
}

/**
 * The phone number on file for someone (#641): for a drill, the Drill teams'
 * number; for a real incident, the on-call roster's. Null when there is none.
 */
export async function phoneOnFile(env: Env, userId: string, drill: boolean): Promise<string | null> {
  const db = new D1Db(env.DB);
  const row = drill
    ? await db.get<{ phone: string | null }>("SELECT phone FROM drill_team_members WHERE slack_user_id = ? AND phone IS NOT NULL AND phone != '' LIMIT 1", [userId])
    : await db.get<{ phone: string | null }>("SELECT phone FROM oncall_responders WHERE id = ? AND phone IS NOT NULL AND phone != '' LIMIT 1", [userId]);
  return row?.phone ?? null;
}

/** What happened with the text and call: delivered per means, or why none went. */
type PhoneOutcome = { sms: boolean; voice: boolean } | "no_phone" | "not_set_up";

const PHONE_WORD = { sms: "text", voice: "call" } as const;

/** " (Slack, text, *call failed*)" for the channel and timeline. */
function meansText(dm: boolean, p: PhoneOutcome | undefined): string {
  if (!p || typeof p === "string") return "";
  const parts = [dm ? "Slack" : "*Slack failed*"];
  for (const k of ["sms", "voice"] as const) parts.push(p[k] ? PHONE_WORD[k] : `*${PHONE_WORD[k]} failed*`);
  return ` (${parts.join(", ")})`;
}

function phoneNote(target: string, p: PhoneOutcome | undefined): string {
  if (p === "no_phone") return `\n<@${target}> has no phone number on file, so only the Slack message went.`;
  if (p === "not_set_up") return "\nTexts and calls aren't set up here, so only the Slack message went.";
  return "";
}

/**
 * Why `target` cannot be escalated to, or null when it can (#335). Paging
 * yourself or the incident app (any bot) looks like help was called when nobody
 * can come. A failed bot lookup does not block: the DM result still decides.
 */
export async function escalateRefusal(slack: SlackClient, from: string, target: string): Promise<string | null> {
  if (target === from) return `<@${target}> is you. Pick someone else to page.`;
  const bot = slack.isBot ? await slack.isBot(target).catch(() => false) : false;
  if (bot) return `<@${target}> is an app, not a person. Pick a person to page.`;
  return null;
}

/** Most people one escalate (slash command or @mention) will page at once. */
export const ESCALATE_MAX_TARGETS = 5;

/**
 * Split `<@A> <@B|name>, <@C> and <@D> message` into the leading mentions (deduped, in
 * order) and the message after them. Null when it does not start with a mention.
 */
export function parseEscalateTargets(arg: string): { targets: string[]; note: string } | null {
  const lead = arg.match(/^((?:<@[A-Z0-9_]+(?:\|[^>]*)?>(?:[\s,&]|and\s+(?=<@))*)+)([\s\S]*)$/i);
  if (!lead) return null;
  const targets: string[] = [];
  for (const m of lead[1].matchAll(/<@([A-Z0-9_]+)(?:\|[^>]*)?>/gi)) if (!targets.includes(m[1])) targets.push(m[1]);
  return { targets, note: lead[2].trim() };
}

/**
 * Who of `targets` gets paged, and one line per person who doesn't (yourself, an
 * app, or past the cap), so nobody is dropped without a word (#335, #541).
 * Checked in parallel: a slash command must be answered within 3 seconds.
 */
export async function checkEscalateTargets(
  slack: SlackClient,
  from: string,
  targets: string[],
): Promise<{ page: string[]; refused: string[] }> {
  const checked = targets.slice(0, ESCALATE_MAX_TARGETS);
  const refusals = await Promise.all(checked.map((t) => escalateRefusal(slack, from, t)));
  return {
    page: checked.filter((_, i) => !refusals[i]),
    refused: [
      ...refusals.filter((r): r is string => r !== null),
      ...targets.slice(ESCALATE_MAX_TARGETS).map((t) => `Not paged <@${t}>: at most ${ESCALATE_MAX_TARGETS} people per escalate.`),
    ],
  };
}

/** DM the target and announce in the channel. Returns whether the DM landed. */
export async function escalateToUser(env: Env, slack: SlackClient, a: EscalateArgs): Promise<boolean> {
  // The message is free text: a typed @channel, @here or user group must not ping
  // everyone when one person is asked for help (#539). `<@U…>` mentions stay.
  const reason = neutralizeBroadcasts(a.reason);
  const drill = await isDrillIncident(env, a.incidentId);
  const dm = await slack
    .postMessage(
      a.target,
      drill
        ? `:test_tube: *Drill, not a real incident.* <@${a.from}> is pulling you into <#${a.channelId}>${reason}`
        : `:rotating_light: <@${a.from}> is pulling you into <#${a.channelId}>${reason}`,
    )
    .then(() => true)
    .catch(() => false);
  // The tick box (#641): text and call them too, the drill marked as a drill.
  let phone: PhoneOutcome | undefined;
  if (a.phone) {
    const number = await phoneOnFile(env, a.target, drill).catch(() => null);
    if (!number) phone = "no_phone";
    else {
      const inc = await new D1Db(env.DB).get<{ name: string }>("SELECT name FROM incidents WHERE id = ?", [a.incidentId]);
      const { textAndCallPerson } = await import("../oncall/notifier");
      const r = await textAndCallPerson(env, number, { incidentId: a.incidentId, name: inc?.name ?? a.incidentId, drill });
      phone = r ? { sms: r.some((x) => x.channel === "sms" && x.ok), voice: r.some((x) => x.channel === "voice" && x.ok) } : "not_set_up";
    }
  }
  // Reached by any means counts as delivered: a text that landed isn't a failed escalation.
  const delivered = dm || (typeof phone === "object" && (phone.sms || phone.voice));
  const means = meansText(dm, phone);
  // Already in the channel (they joined or spoke moments ago, or were watching):
  // that is an acknowledgement, so no "No sign of" note later (#459). A failed
  // lookup counts as not present: the join/post acknowledgement still applies.
  const present = delivered && slack.isMember ? await slack.isMember(a.channelId, a.target).catch(() => false) : false;
  const text = delivered
    ? `<@${a.from}> escalated to <@${a.target}>${means} for more hands${reason}` +
      (present ? `\n:white_check_mark: <@${a.target}> is already here.` : "") +
      phoneNote(a.target, phone)
    : `:warning: <@${a.from}> tried to escalate to <@${a.target}>${means} but the direct message could not be delivered. Mention them here or try someone else.` +
      phoneNote(a.target, phone);
  await slack.postMessage(a.channelId, text).catch(() => {});
  // On the timeline too (#602), from every path (button, slash, @mention).
  const { recordTimelineEvent } = await import("./store");
  await recordTimelineEvent(
    env,
    a.incidentId,
    (delivered
      ? `<@${a.from}> escalated to <@${a.target}>${means}${present ? ", already in the channel" : ""}.`
      : `<@${a.from}> tried to escalate to <@${a.target}>${means}, but the direct message couldn't be delivered.`) +
      (phone === "no_phone" ? " No phone number on file, so Slack only." : phone === "not_set_up" ? " Texts and calls aren't set up, so Slack only." : ""),
  );
  await auditSlack(env, a.from, "incident.escalate", { type: "incident", id: a.incidentId }, {
    target: a.target,
    via: a.via,
    delivered,
    ...(present ? { present: true } : {}),
    // How they were reached (#641), for the paging state.
    ...(phone ? { dm, phone } : {}),
  });
  // The pinned card lists escalations still waiting for an answer (#637).
  const { refreshDashboard } = await import("./dashboard");
  await refreshDashboard(env, a.incidentId);
  return delivered;
}

/**
 * If `userId` was recently escalated into this incident and has not been marked
 * acknowledged yet, mark it and say so in the channel. Returns true when it did.
 * Does nothing once the incident is resolved (#737).
 */
export async function acknowledgeEscalation(
  env: Env,
  slack: SlackClient,
  incidentId: string,
  channelId: string,
  userId: string,
  now = Date.now(),
): Promise<boolean> {
  const db = new D1Db(env.DB);
  const since = new Date(now - ESCALATE_ACK_WINDOW_MS).toISOString();
  const rows = await db.all<{ action: string; actor: string; detail: string | null }>(
    `SELECT action, actor, detail FROM audit_log
      WHERE target_type = 'incident' AND target_id = ? AND at >= ?
        AND action IN ('incident.escalate', 'incident.escalate.ack')
      ORDER BY at ASC`,
    [incidentId, since],
  );
  let pending = false;
  for (const r of rows) {
    let d: { target?: string; delivered?: boolean; present?: boolean } = {};
    try {
      d = r.detail ? JSON.parse(r.detail) : {};
    } catch {
      /* ignore malformed detail */
    }
    // A failed DM was reported as failed; arriving later is not an acknowledgement.
    // Someone already here was acknowledged when escalated (#459).
    if (r.action === "incident.escalate" && d.target === userId) pending = d.delivered !== false && d.present !== true;
    if (r.action === "incident.escalate.ack" && r.actor === `slack:${userId}`) pending = false;
  }
  if (!pending) return false;
  // Nobody is waiting once the incident is resolved, and its timeline must not
  // gain an answer that didn't happen during it (#737).
  const inc = await db.get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
  if (inc?.status === "resolved") return false;
  await auditSlack(env, userId, "incident.escalate.ack", { type: "incident", id: incidentId });
  await slack.postMessage(channelId, `:white_check_mark: <@${userId}> acknowledged the escalation and is here.`).catch(() => {});
  // Timeline and card too (#637).
  const { recordTimelineEvent } = await import("./store");
  await recordTimelineEvent(env, incidentId, `<@${userId}> answered the escalation and is here.`);
  const { refreshDashboard } = await import("./dashboard");
  await refreshDashboard(env, incidentId);
  return true;
}

/** How long an escalation may sit unanswered before the channel is told (minutes). */
export const ESCALATE_NUDGE_MIN: Record<string, number> = { sev1: 5, sev2: 10, sev3: 15, sev4: 15 };

interface SweepRow {
  at: string;
  actor: string;
  action: string;
  detail: string | null;
  incident_id: string;
  severity: string;
  channel: string;
}

interface Pending {
  incidentId: string;
  channel: string;
  severity: string;
  target: string;
  from: string;
  at: number;
}

/**
 * Cron sweep (1-minute tick): an escalation whose DM landed but whose target has
 * not joined or spoken within the severity's window gets ONE visible note in
 * the incident channel naming who is on call, so the sender doesn't have to ask
 * "is anyone coming?". Tracked through audit entries, no schema change.
 */
export async function sweepEscalationNudges(
  env: Env,
  slack: SlackClient,
  now: Date = new Date(),
): Promise<{ nudged: number }> {
  const db = new D1Db(env.DB);
  const nowMs = now.getTime();
  const rows = await db.all<SweepRow>(
    `SELECT a.at, a.actor, a.action, a.detail, a.target_id AS incident_id, i.severity, ic.channel
       FROM audit_log a
       JOIN incidents i ON i.id = a.target_id
       JOIN incident_channels ic ON ic.incident_id = i.id
      WHERE a.target_type = 'incident' AND a.at >= ?
        AND a.action IN ('incident.escalate', 'incident.escalate.ack', 'incident.escalate.nudge')
        AND i.status != 'resolved'
      ORDER BY a.at ASC`,
    [new Date(nowMs - ESCALATE_ACK_WINDOW_MS).toISOString()],
  );
  // Latest open escalation per incident + target; an ack or a nudge closes it.
  const open = new Map<string, Pending>();
  for (const r of rows) {
    let d: { target?: string; delivered?: boolean; present?: boolean } = {};
    try {
      d = r.detail ? JSON.parse(r.detail) : {};
    } catch {
      /* ignore malformed detail */
    }
    if (r.action === "incident.escalate") {
      if (!d.target) continue;
      const key = `${r.incident_id}|${d.target}`;
      // A failed DM was already reported to the channel at the time; someone
      // already in the channel was acknowledged then (#459).
      if (d.delivered === false || d.present === true) open.delete(key);
      else
        open.set(key, {
          incidentId: r.incident_id,
          channel: r.channel,
          severity: r.severity,
          target: d.target,
          from: r.actor.replace(/^slack:/, ""),
          at: Date.parse(r.at),
        });
    } else if (r.action === "incident.escalate.ack") {
      open.delete(`${r.incident_id}|${r.actor.replace(/^slack:/, "")}`);
    } else if (d.target) {
      open.delete(`${r.incident_id}|${d.target}`);
    }
  }
  let nudged = 0;
  for (const p of open.values()) {
    const windowMs = scaledDurationMs(env, (ESCALATE_NUDGE_MIN[p.severity] ?? 15) * 60_000);
    const waited = nowMs - p.at;
    if (waited < windowMs) continue;
    // Who to try next: whoever is on call, or the one after them if that is
    // the person who is not answering.
    // In a drill that is the drill on-call, never the real rotation (#317).
    // If the incident can't be read (e.g. a drill purged mid-escalation), nobody
    // is named: a failed lookup used to fall back to the real rotation.
    const next = await onCallFor(env, p.incidentId, { notThis: p.target, at: now });
    const who = next && next.id !== p.target && next.id !== p.from ? `<@${next.id}>` : null;
    const text =
      `:hourglass_flowing_sand: No sign of <@${p.target}> yet, ${elapsedLabel(env, waited)} after <@${p.from}> escalated to them. ` +
      (who
        ? `Next on call is ${who}: escalate to them with \`/incident escalate\` if you still need hands.`
        : `Try someone else with \`/incident escalate\` if you still need hands.`);
    // Record first so a failed post cannot make the sweep repeat every minute.
    await auditSystem(env, "cron", "incident.escalate.nudge", { type: "incident", id: p.incidentId }, {
      target: p.target,
      next: next?.id ?? null,
    });
    await slack.postMessage(p.channel, text).catch(() => {});
    const { recordTimelineEvent } = await import("./store");
    await recordTimelineEvent(env, p.incidentId, `No answer from <@${p.target}> ${elapsedLabel(env, waited)} after <@${p.from}> escalated to them.`);
    nudged++;
  }
  return { nudged };
}
