// Timeline facts (#600): a short, timestamped note of something that happened,
// such as "03:00 payments provider restarted a node". People add them from
// Slack (/incident fact), the web incident page, or the MCP tool
// add_timeline_fact, typically while digging through monitoring with Claude.
//
// A fact carries its own time, which can be before the incident was declared,
// and the timeline sorts by it. It is NOT a status update: it changes no
// status, doesn't count as the latest stakeholder update, resets no reminder
// and posts nothing in the channel. Who added it, and when, is kept, so a
// backdated fact shows it was added later.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { visibleText } from "./visibleText";
import { defuseUpdateMarkup } from "../slack/escape";
import { declarerLabel } from "../postmortem/service";

export const FACT_MAX = 500;
/** How far before the incident was declared a fact may be dated. */
const MAX_BEFORE_DECLARE_MS = 30 * 24 * 60 * 60 * 1000;
/** Clock skew allowed for a fact dated "now" from another machine. */
const MAX_FUTURE_MS = 5 * 60 * 1000;

export interface IncidentFact {
  id: string;
  incident_id: string;
  occurred_at: string;
  body: string;
  /** Audit-style actor: slack:U…, web:U…, claude:U…, mcp:<agent>. */
  added_by: string;
  added_at: string;
}

/** How a fact's author is shown: a mention, "<@U> (via Claude)", "<agent> (agent)". */
export function factAuthor(actor: string): string {
  return declarerLabel(actor) ?? "someone";
}

/** A backdated fact says it was added later (more than 5 minutes after it happened). */
export function addedLater(f: Pick<IncidentFact, "occurred_at" | "added_at">): boolean {
  return Date.parse(f.added_at) - Date.parse(f.occurred_at) > 5 * 60 * 1000;
}

export async function listIncidentFacts(db: D1Db, incidentId: string): Promise<IncidentFact[]> {
  return db
    .all<IncidentFact>("SELECT * FROM incident_facts WHERE incident_id = ? ORDER BY occurred_at, added_at", [incidentId])
    .catch(() => []);
}

// --- Time parsing -------------------------------------------------------------

/** True when y-m-d is a real calendar day (rejects 31 November, 30 February). */
export function isRealDay(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** Like Date.parse for a time a person typed, but NaN for a day that doesn't exist (31 Nov) instead of rolling over. */
export function parseTimeStrict(input: string): number {
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})/.exec(input);
  if (m && !isRealDay(+m[1], +m[2], +m[3])) return NaN;
  return Date.parse(input);
}

/** The UTC instant of a wall-clock time in an IANA zone. */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offsetAt = (ms: number) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
      })
        .formatToParts(new Date(ms))
        .map((p) => [p.type, p.value]),
    );
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    return asUtc - Math.floor(ms / 60000) * 60000;
  };
  let t = guess - offsetAt(guess);
  t = guess - offsetAt(t); // second pass settles a DST edge
  return new Date(t);
}

/** Today's date in a zone, as [y, m, d]. */
function zonedDate(now: Date, tz: string): [number, number, number] {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return [+p.year, +p.month, +p.day];
}

// Zone abbreviations people type after a time. Most name more than one zone
// (CST, IST) or shift with the season (AEST in summer), so only the team's own
// is read; the rest are refused rather than guessed (#721). The short ones and
// EST must be in capitals: "est." and "et" are also ordinary words.
const ZONE_ANY_CASE = /^(?:AE[SD]T|AC[SD]T|AW[SD]T|NZ[SD]T|EDT|[CMP][SD]T|AK[SD]T|HST|IST|BST|WES?T|CES?T|EES?T|MSK|SAST|PKT|JST|KST|SGT|HKT)$/i;
const ZONE_CAPITALS = /^(?:EST|ET|CT|MT|PT)$/;
const isZoneAbbreviation = (s: string) => ZONE_ANY_CASE.test(s) || ZONE_CAPITALS.test(s);

/** Minutes east of UTC for "UTC", "GMT", "Z", "UTC+11", "GMT-3:30"; null when it isn't one. */
function utcOffsetMinutes(zone: string): number | null {
  const m = /^(?:(?:UTC|GMT)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?|Z)$/i.exec(zone);
  if (!m) return null;
  const [h, mi] = [Number(m[2] ?? 0), Number(m[3] ?? 0)];
  if (h > 14 || mi > 59) return null;
  return (m[1] === "-" ? -1 : 1) * (h * 60 + mi);
}

/** True when `abbr` is what the team's zone is called at that instant (AEDT in a Melbourne summer). */
function isTeamZoneName(abbr: string, iso: string, tz: string): boolean {
  // Each locale only knows its own region's abbreviations.
  return ["en-AU", "en-US", "en-GB", "en-NZ", "en-CA", "en-IN"].some((locale) =>
    new Intl.DateTimeFormat(locale, { timeZone: tz, timeZoneName: "short" })
      .formatToParts(new Date(iso))
      .some((p) => p.type === "timeZoneName" && p.value.toUpperCase() === abbr.toUpperCase()),
  );
}

/** The first word after a time reads as a zone or offset, so the time can't be taken as the team's. */
function startsWithZone(rest: string): boolean {
  const word = (rest.split(/\s/)[0] ?? "").replace(/^\(/, "").replace(/[):,\-–—]+$/, "");
  return /^(?:UTC|GMT)(?:[+-]\d.*)?$/i.test(word) || word === "Z" || isZoneAbbreviation(word) || /^[+-]\d{1,2}:\d{2}$/.test(word);
}

/**
 * When a fact happened, from what a person typed. Accepts:
 * - "now";
 * - an ISO 8601 time with a zone ("2026-12-23T03:00:00+11:00", "…Z");
 * - "YYYY-MM-DD HH:MM" in the team's zone;
 * - a clock time in the team's zone ("03:00", "3:05pm", "3am"): the most
 *   recent such time at or before now, so "03:00" typed at 06:00 is today
 *   and typed at 01:00 is yesterday;
 * - either of the last two followed by UTC, GMT, an offset from them ("UTC+11")
 *   or the team zone's own abbreviation (#721).
 * Null when it can't be read, including any other zone.
 */
export function parseFactTime(input: string, now: Date, tz: string): string | null {
  const s = input.trim();
  if (/^now$/i.test(s)) return now.toISOString();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = parseTimeStrict(s);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  const zoned = s.match(/^(.*(?:\d|[ap]m))\s*(?:\(([a-z][a-z0-9:+-]*)\)|((?:UTC|GMT|Z)(?:[+-][\d:]+)?|[a-z]{2,4}))$/i);
  const zone = zoned?.[2] ?? zoned?.[3];
  if (zoned && zone && !/^[ap]m$/i.test(zone)) {
    const offset = utcOffsetMinutes(zone);
    if (offset !== null) {
      // Read it on a UTC clock moved by the offset, then move back.
      const ms = offset * 60 * 1000;
      const at = parseFactTime(zoned[1], new Date(now.getTime() + ms), "UTC");
      return at && new Date(Date.parse(at) - ms).toISOString();
    }
    if (!isZoneAbbreviation(zone)) return null;
    const at = parseFactTime(zoned[1], now, tz);
    return at && isTeamZoneName(zone, at, tz) ? at : null;
  }
  const dated = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
  if (dated) {
    const [, y, mo, d, h, mi] = dated.map(Number);
    if (h > 23 || mi > 59 || !isRealDay(y, mo, d)) return null;
    return zonedToUtc(y, mo, d, h, mi, tz).toISOString();
  }
  const clock = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (clock && (clock[2] !== undefined || clock[3] !== undefined)) {
    let h = Number(clock[1]);
    const mi = clock[2] !== undefined ? Number(clock[2]) : 0;
    const ap = clock[3]?.toLowerCase();
    if (ap) {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (ap === "pm" ? 12 : 0);
    }
    if (h > 23 || mi > 59) return null;
    const [y, mo, d] = zonedDate(now, tz);
    let t = zonedToUtc(y, mo, d, h, mi, tz);
    if (t.getTime() > now.getTime() + MAX_FUTURE_MS) {
      const yesterday = new Date(Date.UTC(y, mo - 1, d) - 24 * 60 * 60 * 1000);
      t = zonedToUtc(yesterday.getUTCFullYear(), yesterday.getUTCMonth() + 1, yesterday.getUTCDate(), h, mi, tz);
    }
    return t.toISOString();
  }
  return null;
}

/**
 * Split "<when> <fact>" typed in Slack, e.g. "03:00 servers started crashing",
 * "3am: servers…", "2026-12-23 03:00 servers…". The longest leading time that
 * parses wins; a trailing ":" "," or "-" after the time is dropped. Null when a
 * zone that can't be used follows the time: saving it in the team's zone would
 * put the fact hours off (#721).
 */
export function splitWhenAndFact(text: string, now: Date, tz: string): { occurredAt: string; body: string } | null {
  const words = text.trim().split(/\s+/);
  for (let n = Math.min(3, words.length - 1); n >= 1; n--) {
    const typed = words.slice(0, n).join(" ");
    const when = typed.replace(/[:,\-–—]$/, "");
    const at = parseFactTime(when, now, tz);
    if (!at) continue;
    const rest = words.slice(n).join(" ");
    // "09:15: UTC clock drifted" and "now UTC …" have no zone after the time.
    if (when === typed && !/^now$/i.test(when) && startsWithZone(rest)) return null;
    // "09:15 UTC +11": an offset split from its UTC.
    if (/(?:UTC|GMT)$/i.test(when) && /^[+-]\d{1,2}(?::?\d{2})?(?:\s|$)/.test(rest)) return null;
    return { occurredAt: at, body: rest.replace(/^[-:–—]\s*/, "") };
  }
  return null;
}

// --- Adding -----------------------------------------------------------------

export type AddFactResult =
  | { ok: true; fact: IncidentFact }
  | { ok: false; error: "not_found" | "invalid_fact" | "invalid_time" | "too_early" | "in_future"; message: string };

/**
 * Add a fact to an incident's timeline. Open or resolved: a fact found during
 * the post-mortem belongs on the record too, and it changes no state.
 */
export async function addIncidentFact(
  env: Env,
  incidentId: string,
  input: { occurredAt: string; body: unknown; actor: string },
  now: Date = new Date(),
): Promise<AddFactResult> {
  const db = new D1Db(env.DB);
  const inc = await db.get<{ created_at: string }>("SELECT created_at FROM incidents WHERE id = ?", [incidentId]);
  if (!inc) return { ok: false, error: "not_found", message: `No incident ${incidentId}.` };
  const typed = typeof input.body === "string" ? visibleText(input.body).replace(/\s+/g, " ") : "";
  // The limit applies to the text as typed; defusing can make it longer (#707).
  if (!typed || typed.length > FACT_MAX) {
    return { ok: false, error: "invalid_fact", message: `A fact must be 1 to ${FACT_MAX} characters.` };
  }
  // Same cleanup as updates, notes and descriptions: no live mentions, links show where they go.
  const body = defuseUpdateMarkup(typed);
  const at = parseTimeStrict(input.occurredAt);
  if (!Number.isFinite(at)) return { ok: false, error: "invalid_time", message: "The time couldn't be read." };
  if (at > now.getTime() + MAX_FUTURE_MS) {
    return { ok: false, error: "in_future", message: "A fact can't be dated in the future." };
  }
  if (at < Date.parse(inc.created_at) - MAX_BEFORE_DECLARE_MS) {
    return { ok: false, error: "too_early", message: "A fact can be dated at most 30 days before the incident was declared." };
  }
  const fact: IncidentFact = {
    id: `if_${crypto.randomUUID()}`,
    incident_id: incidentId,
    occurred_at: new Date(at).toISOString(),
    body,
    added_by: input.actor,
    added_at: now.toISOString(),
  };
  await db.run(
    "INSERT INTO incident_facts (id, incident_id, occurred_at, body, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)",
    [fact.id, fact.incident_id, fact.occurred_at, fact.body, fact.added_by, fact.added_at],
  );
  return { ok: true, fact };
}
