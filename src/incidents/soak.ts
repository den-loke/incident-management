/// <reference types="@cloudflare/workers-types" />
// Monitoring soak (#280). Real incidents often end with "keep it open until
// we've had 24 hours of quiet". Setting Monitoring can carry a check-back time
// (`/incident status monitoring until 24h: fix deployed`, or the same phrase to
// the bot). While that time is in the future the stale-update reminders pause;
// when it arrives the reminder sweep posts ONE prompt with Request resolve and
// Extend 24h buttons. Resolve reuses the two-person resolve unchanged.
//
// Hard-coded (single-tenant): the extension is 24 hours, the longest soak is 7
// days. Durations go through the test time scale like every other timer.

import type { Env } from "../env";
import { scaledDurationMs } from "../timeScale";
import { D1Db } from "../status/d1";
import { endSoak, extendPromptedSoak, startSoak, takeSoakPromptTs } from "./store";
import type { IncidentStatus } from "../status/types";
import { CONTROL_RESOLVE_ACTION } from "./controls";
export { soakDurationLabel } from "./soakFormat";

/** Button on the soak-ended prompt: watch for another 24 hours. */
export const SOAK_EXTEND_ACTION = "inc_soak_extend";

const MINUTE = 60_000;
/** Shortest and longest check-back a person can ask for (nominal time). */
export const SOAK_MIN_MS = 5 * MINUTE;
export const SOAK_MAX_MS = 7 * 24 * 60 * MINUTE;
/** What "Extend 24h" adds (nominal time). */
export const SOAK_EXTEND_MS = 24 * 60 * MINUTE;

// Seconds and weeks are read too, then clamped like any other duration, so
// "for 30s" waits the shortest soak and "for 2 weeks" the longest (#454).
const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: MINUTE,
  h: 60 * MINUTE,
  d: 24 * 60 * MINUTE,
  w: 7 * 24 * 60 * MINUTE,
};
const DURATION = String.raw`(\d{1,4}(?:\.\d)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)\b`;
/**
 * "for <number> <time word>" that we couldn't read ("for 3 months", "for
 * 99999h"). Only a number followed by a time word, so "for 3 customers" is
 * still an ordinary note (#454).
 */
const FOR_TIME_WORD = new RegExp(
  String.raw`^for\s+\d[\d.,]*\s*(?:[smhdwy]|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|fortnights?|mos?|months?|yrs?|years?)\b`,
  "i",
);

/** The refusal for a check-back phrase we couldn't read; the status is left alone. */
export const SOAK_UNREADABLE_TEXT =
  "I couldn't read that as a check-back time. Try `until 24h: note` or `until 2d: note` (5 minutes to 7 days). The status was not changed.";

function durationMs(amount: string, unit: string): number | undefined {
  const ms = Number(amount) * UNIT_MS[unit[0].toLowerCase()];
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(SOAK_MAX_MS, Math.max(SOAK_MIN_MS, ms));
}

export interface SoakRequest {
  /** Nominal length of the soak, clamped to SOAK_MIN_MS..SOAK_MAX_MS. */
  durationMs: number;
  /** The note with the check-back phrase removed. */
  rest: string;
}

/**
 * A check-back phrase at the start of a Monitoring note: "until 24h: fix
 * deployed", "for 2 days, watching error rate". Returns undefined when the note
 * doesn't start with one, so an ordinary note is left exactly as typed. A list on
 * the next line keeps its first dash (#698).
 */
export function parseSoakNote(note: string): SoakRequest | undefined {
  const m = note.trim().match(new RegExp(String.raw`^(?:until|for)\s+${DURATION}(?:[\s:,.;\-—–]*\n[^\S\n]*(?=[-—–]\s)|[\s:,.;\-—–]*)`, "i"));
  if (!m) return undefined;
  const ms = durationMs(m[1], m[2]);
  if (!ms) return undefined;
  return { durationMs: ms, rest: note.trim().slice(m[0].length).trim() };
}

/**
 * A note that starts with "until <something>" but isn't a duration we can read
 * ("until banana", "until 0h", "until tomorrow"), or with "for <number> <time
 * word>" we can't read ("for 3 months"): the person wanted a soak, so the
 * caller refuses rather than saving the words as the note (#332, #454).
 */
export function isUnreadableSoak(note: string): boolean {
  const t = note.trim();
  return (/^until\s+\S/i.test(t) || FOR_TIME_WORD.test(t)) && !parseSoakNote(t);
}

/**
 * The same, in a message to the bot ("set status to monitoring for 3 months").
 * Narrower than the slash command: only a number-led phrase counts, so a
 * conversational "monitoring until the vendor confirms" still just sets the
 * status (#454).
 */
export function isUnreadableSoakMention(raw: string): boolean {
  const m = raw.match(/\bmonitoring\s+((?:until|for)\s+\d[\s\S]*)$/i);
  return !!m && isUnreadableSoak(m[1]);
}

/**
 * The same phrase in a message to the bot ("set status to monitoring until 24h:
 * fix deployed"). Read from what the person typed, so it doesn't depend on a
 * classifier carrying the phrase through.
 */
export function parseSoakMention(raw: string): SoakRequest | undefined {
  const m = raw.match(new RegExp(String.raw`\bmonitoring\s+((?:until|for)\s+${DURATION}[\s\S]*)$`, "i"));
  return m ? parseSoakNote(m[1]) : undefined;
}

/** "<!date^…>" so each reader sees the time in their own time zone. */
export function soakSlackDate(iso: string): string {
  const secs = Math.floor(Date.parse(iso) / 1000);
  if (!Number.isFinite(secs)) return iso;
  return `<!date^${secs}^{date_short_pretty} at {time}|${iso}>`;
}

/** The check-back time for a soak starting now, with the test time scale applied. */
export function soakUntil(env: Env, nominalMs: number, now: Date = new Date()): string {
  return new Date(now.getTime() + scaledDurationMs(env, nominalMs)).toISOString();
}

/** Is this incident inside a soak whose check-back time hasn't arrived? */
export function soakActive(
  inc: { status: IncidentStatus; monitoring_until?: string | null },
  nowMs: number = Date.now(),
): boolean {
  return inc.status === "monitoring" && !!inc.monitoring_until && Date.parse(inc.monitoring_until) > nowMs;
}

/** The line the pinned card shows for a soak, or undefined when there is none. */
export function soakLine(
  inc: { status: IncidentStatus; monitoring_until?: string | null },
  nowMs: number = Date.now(),
): string | undefined {
  if (inc.status !== "monitoring" || !inc.monitoring_until) return undefined;
  return soakActive(inc, nowMs)
    ? `:eyes: *Monitoring until* ${soakSlackDate(inc.monitoring_until)}. I'll check back then.`
    : `:alarm_clock: *Soak ended* ${soakSlackDate(inc.monitoring_until)}. Resolve, or extend.`;
}

/** The one prompt posted when the check-back time arrives. */
export function soakEndedText(who: string): string {
  return `:alarm_clock: ${who} Soak ended. Resolve, or extend?`;
}
export function soakEndedBlocks(who: string): unknown[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: soakEndedText(who) } },
    {
      type: "actions",
      block_id: "inc_soak_ended",
      elements: [
        // The existing two-person resolve: this only requests it.
        { type: "button", text: { type: "plain_text", text: "Request resolve" }, action_id: CONTROL_RESOLVE_ACTION, style: "primary" },
        { type: "button", text: { type: "plain_text", text: "Extend 24h" }, action_id: SOAK_EXTEND_ACTION },
      ],
    },
  ];
}

/**
 * Record what a status change means for the soak. Monitoring with a check-back
 * starts (or restarts) one; Monitoring without one leaves a running soak alone;
 * any other status ends it.
 */
export async function applySoakOnStatus(
  env: Env,
  incidentId: string,
  status: IncidentStatus,
  nominalMs?: number,
): Promise<string | undefined> {
  if (status === "monitoring") {
    if (!nominalMs) return undefined;
    const until = soakUntil(env, nominalMs);
    await startSoak(env, incidentId, until);
    // A new soak settles an ended one's prompt; the next check-back posts a new one (#357).
    await settleSoakPrompt(env, incidentId, `:eyes: Soak ended. Monitoring again until ${soakSlackDate(until)}.`);
    return until;
  }
  await endSoak(env, incidentId);
  await settleSoakPrompt(
    env,
    incidentId,
    status === "resolved" ? ":white_check_mark: Soak ended. Incident resolved." : `Soak ended. Status changed to ${STATUS_WORD[status]}.`,
  );
  return undefined;
}

const STATUS_WORD: Record<IncidentStatus, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

/**
 * Rewrite the soak-ended prompt to a plain line without buttons, once something
 * has settled its question: a resolve, a resolve request, a status change or a
 * new soak (#357). The stored ts is cleared in the same statement that claims
 * it, so of two settlers arriving together only one rewrites the message, and
 * a prompt that was never posted (or is already settled) is left alone.
 * A resolve request only half-settles it (`keep`): the buttons go, but the ts
 * stays so the confirm (or a cancel followed by a status change) has the last
 * word. Best-effort: a Slack failure never fails the action that settled it.
 */
export async function settleSoakPrompt(
  env: Env,
  incidentId: string,
  line: string,
  opts: { /** Rewrite but keep the ts, so a later resolve can rewrite it again. */ keep?: boolean } = {},
): Promise<boolean> {
  try {
    const db = new D1Db(env.DB);
    const row = await db.get<{ soak_prompt_ts: string | null; channel: string | null }>(
      `SELECT i.soak_prompt_ts, ic.channel FROM incidents i
         LEFT JOIN incident_channels ic ON ic.incident_id = i.id
        WHERE i.id = ?`,
      [incidentId],
    );
    if (!row?.soak_prompt_ts) return false;
    if (opts.keep) {
      if (!row.channel) return false;
      const { buildDeclareSlack } = await import("./commands");
      await (await buildDeclareSlack(env)).updateMessage(row.channel, row.soak_prompt_ts, line, soakSettledBlocks(line));
      return true;
    }
    const claimed = await takeSoakPromptTs(env, incidentId, row.soak_prompt_ts);
    if (!claimed || !row.channel) return false;
    const { buildDeclareSlack } = await import("./commands");
    const slack = await buildDeclareSlack(env);
    await slack.updateMessage(row.channel, row.soak_prompt_ts, line, soakSettledBlocks(line));
    return true;
  } catch {
    return false;
  }
}

/** The soak-ended prompt once its question is settled: the line, no buttons. */
export function soakSettledBlocks(line: string): unknown[] {
  return [{ type: "section", text: { type: "mrkdwn", text: line } }];
}

/** The soak-ended prompt once someone extended it: no buttons left (#333). */
export function soakExtendedBlocks(userId: string, until: string): unknown[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `:eyes: Soak ended. Extended by <@${userId}> until ${soakSlackDate(until)}.` },
    },
  ];
}

export type ExtendOutcome =
  | { ok: true; until: string }
  | { ok: false; reason: "not_monitoring" | "not_found" | "no_ended_soak"; until?: string | null };

/**
 * "Extend 24h": watch for another 24 hours from now (or from the current
 * check-back time, if that is still ahead). Only while the incident is at
 * Monitoring with a soak that has ended and been prompted (`soak_prompted_at`
 * set); the check and the write are one statement, so a resolve landing at the
 * same moment can't be extended, and of several clicks on the same prompt only
 * the first extends (#333). A button on an old prompt, after the incident went
 * back to Monitoring without a check-back time, starts nothing.
 */
export async function extendSoak(env: Env, incidentId: string, now: Date = new Date()): Promise<ExtendOutcome> {
  const db = new D1Db(env.DB);
  const inc = await db.get<{ status: IncidentStatus; monitoring_until: string | null; soak_prompted_at: string | null }>(
    "SELECT status, monitoring_until, soak_prompted_at FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return { ok: false, reason: "not_found" };
  if (inc.status !== "monitoring") return { ok: false, reason: "not_monitoring" };
  if (!inc.soak_prompted_at) return { ok: false, reason: "no_ended_soak", until: inc.monitoring_until };
  const from = Math.max(now.getTime(), inc.monitoring_until ? Date.parse(inc.monitoring_until) || 0 : 0);
  // Never further out than the longest soak, however many times it is pressed.
  const until = new Date(
    Math.min(from + scaledDurationMs(env, SOAK_EXTEND_MS), now.getTime() + scaledDurationMs(env, SOAK_MAX_MS)),
  ).toISOString();
  // The Extend click rewrites its own prompt, so the stored ts is done with too (#357).
  if (!(await extendPromptedSoak(env, incidentId, until, inc.soak_prompted_at))) {
    // Someone else answered the same prompt a moment earlier, or the status moved.
    const now2 = await db.get<{ status: IncidentStatus; monitoring_until: string | null }>(
      "SELECT status, monitoring_until FROM incidents WHERE id = ?",
      [incidentId],
    );
    return now2?.status === "monitoring"
      ? { ok: false, reason: "no_ended_soak", until: now2.monitoring_until }
      : { ok: false, reason: "not_monitoring" };
  }
  return { ok: true, until };
}
