/// <reference types="@cloudflare/workers-types" />
// On-call rotation. See docs/SPEC_ONCALL.md §2.
//
// One opinionated shape: weekly hand-off (ONCALL_ROTATION_DAYS, default 7),
// changeover Monday 10:00 in ONCALL_TZ (default Australia/Melbourne), round-robin
// over active responders ordered by sort_order then id. Shifts are materialised
// ahead by a daily cron so "who is on call now/next" is a single indexed read;
// overrides are is_override=1 rows that win over the base rotation.

import type { Env } from "../env";
import { D1Db } from "../status/d1";

const DEFAULT_TZ = "Australia/Melbourne";
const DEFAULT_ROTATION_DAYS = 7;
const CHANGEOVER_DOW = 1; // Monday (0=Sun..6=Sat)
const CHANGEOVER_HOUR = 10; // 10:00 local
const DAY_MS = 24 * 60 * 60 * 1000;

export interface Responder {
  id: string;
  name: string;
  phone: string | null;
  active: number;
  sort_order: number;
}

export interface Shift {
  id: string;
  responder: string;
  starts_at: string;
  ends_at: string;
  is_override: number;
}

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

/** The fixed rotation shape, for display ("weekly, Monday 10:00 Australia/Melbourne"). */
export function rotationInfo(env: Env): { days: number; tz: string; changeover: string } {
  const day = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][CHANGEOVER_DOW];
  return { days: rotationDays(env), tz: tz(env), changeover: `${day} ${String(CHANGEOVER_HOUR).padStart(2, "0")}:00` };
}

function tz(env: Env): string {
  return env.ONCALL_TZ || DEFAULT_TZ;
}
function rotationDays(env: Env): number {
  const n = Number(env.ONCALL_ROTATION_DAYS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_ROTATION_DAYS;
}

/**
 * The wall-clock parts of an instant, rendered in a given IANA timezone.
 * Uses Intl (full ICU is available in Workers) so we need no tz dependency.
 */
function partsInTz(at: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(at)) p[part.type] = part.value;
  const dowMap: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  };
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour === "24" ? "0" : p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    dow: dowMap[p.weekday],
  };
}

/**
 * The UTC instant of the most recent changeover (Monday CHANGEOVER_HOUR local,
 * in `timeZone`) at or before `at`. Robust across DST because we re-derive the
 * local wall-clock of a candidate instant and step by whole days.
 */
function lastChangeoverBefore(at: Date, timeZone: string): Date {
  const p = partsInTz(at, timeZone);
  // Days since the last Monday (in local wall-clock terms).
  let daysSinceMon = (p.dow - CHANGEOVER_DOW + 7) % 7;
  // If today is the changeover day but before the hour, the changeover was a week ago.
  if (daysSinceMon === 0 && p.hour < CHANGEOVER_HOUR) daysSinceMon = 7;

  // Start from `at`, walk back to the target local date, then pin the hour.
  // We approximate the local midnight of the target day, then binary-adjust the
  // hour by comparing rendered local hour to CHANGEOVER_HOUR.
  const target = new Date(at.getTime() - daysSinceMon * DAY_MS);
  // Snap to local CHANGEOVER_HOUR:00 on the target local day.
  let guess = target;
  for (let i = 0; i < 4; i++) {
    const gp = partsInTz(guess, timeZone);
    const deltaHours = gp.hour - CHANGEOVER_HOUR;
    const deltaMin = gp.minute;
    const deltaSec = gp.second;
    guess = new Date(
      guess.getTime() -
        deltaHours * 3600 * 1000 -
        deltaMin * 60 * 1000 -
        deltaSec * 1000,
    );
    const check = partsInTz(guess, timeZone);
    if (check.hour === CHANGEOVER_HOUR && check.minute === 0 && check.second === 0)
      break;
  }
  // Zero any residual sub-second so the anchor (and thus starts_at) is stable
  // across cron runs — this is what makes generateShifts idempotent.
  guess = new Date(Math.floor(guess.getTime() / 1000) * 1000);
  return guess;
}

/**
 * The UTC instant of CHANGEOVER_HOUR:00 local on the calendar date `dayOffset`
 * days after the local date of `anchor`. Each window edge is derived from its
 * own local date, so a clock change inside the horizon does not move it (#658).
 */
function changeoverOnLocalDay(anchor: Date, dayOffset: number, timeZone: string): Date {
  const a = partsInTz(anchor, timeZone);
  // Date.UTC normalises overflowing days, so this is plain calendar arithmetic.
  const wantedWall = Date.UTC(a.year, a.month - 1, a.day + dayOffset, CHANGEOVER_HOUR, 0, 0);
  let guess = wantedWall;
  for (let i = 0; i < 3; i++) {
    const p = partsInTz(new Date(guess), timeZone);
    const gotWall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    if (gotWall === wantedWall) break;
    guess -= gotWall - wantedWall;
  }
  return new Date(guess);
}

async function activeResponders(db: D1Db): Promise<Responder[]> {
  return db.all<Responder>(
    "SELECT id, name, phone, active, sort_order FROM oncall_responders WHERE active = 1 ORDER BY sort_order, id",
  );
}

/**
 * The active responder after whoever holds the latest base shift starting before
 * `beforeIso`, in rotation order (#746). Continuing from the holder, not from the
 * week number, keeps the next week going to the next person after a roster change.
 * The holder may be paused or removed: the next active person after their place in
 * the order is used. Null when there is no earlier base shift.
 */
async function successorOfPrevious(db: D1Db, active: Responder[], beforeIso: string): Promise<Responder | null> {
  const prev = await db.get<{ responder: string; sort_order: number | null }>(
    `SELECT s.responder AS responder, r.sort_order AS sort_order
       FROM oncall_shifts s LEFT JOIN oncall_responders r ON r.id = s.responder
      WHERE s.is_override = 0 AND s.starts_at < ?
      ORDER BY s.starts_at DESC LIMIT 1`,
    [beforeIso],
  );
  if (!prev) return null;
  const i = active.findIndex((r) => r.id === prev.responder);
  if (i >= 0) return active[(i + 1) % active.length];
  if (prev.sort_order == null) return null;
  const after = active.find(
    (r) => r.sort_order > prev.sort_order! || (r.sort_order === prev.sort_order && r.id > prev.responder),
  );
  return after ?? active[0];
}

/**
 * Ensure base (non-override) shifts exist from the current changeover forward
 * `weeksAhead` windows. Idempotent: only inserts a window that does not already
 * have a base shift starting at that instant. Safe to re-run (cron discipline).
 */
export async function generateShifts(
  env: Env,
  weeksAhead = 4,
  now: Date = new Date(),
): Promise<{ inserted: number }> {
  const db = new D1Db(env.DB);
  const responders = await activeResponders(db);
  if (responders.length === 0) return { inserted: 0 };

  const days = rotationDays(env);
  const start = lastChangeoverBefore(now, tz(env));

  // Anchor the round-robin deterministically to the epoch so re-runs and future
  // windows keep the same responder ordering regardless of when cron fires.
  const windowIndexAtStart = Math.floor(start.getTime() / (days * DAY_MS));

  let inserted = 0;
  for (let w = 0; w < weeksAhead; w++) {
    const s = changeoverOnLocalDay(start, w * days, tz(env));
    const e = changeoverOnLocalDay(start, (w + 1) * days, tz(env));
    const startsAt = s.toISOString();

    // Match within 3 hours, not exactly: shifts stored before #658 were stepped in
    // fixed 24-hour blocks and sit an hour off after a clock change; a second set
    // must not be added next to them.
    const existing = await db.get<{ id: string }>(
      "SELECT id FROM oncall_shifts WHERE starts_at >= ? AND starts_at <= ? AND is_override = 0",
      [new Date(s.getTime() - 3 * 3600_000).toISOString(), new Date(s.getTime() + 3 * 3600_000).toISOString()],
    );
    if (existing) continue;

    const responder =
      (await successorOfPrevious(db, responders, new Date(s.getTime() - 3 * 3600_000).toISOString())) ??
      responders[(((windowIndexAtStart + w) % responders.length) + responders.length) % responders.length];
    await db.run(
      "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 0)",
      [uid("shift"), responder.id, startsAt, e.toISOString()],
    );
    inserted++;
  }
  return { inserted };
}

/**
 * Insert a manual override shift. Overrides win over the base rotation for any
 * instant they cover (see whoIsOnCall).
 */
export async function setOverride(
  env: Env,
  responder: string,
  startsAt: string,
  endsAt: string,
): Promise<string> {
  const db = new D1Db(env.DB);
  const id = uid("shift");
  await db.run(
    "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 1)",
    // whoIsOnCall compares these as text, so store the UTC form whatever was sent (#297).
    [id, responder, new Date(startsAt).toISOString(), new Date(endsAt).toISOString()],
  );
  return id;
}

export type CancelOverrideResult =
  | { result: "cancelled"; responder: string; starts_at: string; ends_at: string; previous_ends_at: string }
  | { result: "not_found" }
  | { result: "already_ended" };

/**
 * End an override early (#477). Nothing is deleted, so history is kept: one
 * that has started ends now, one still in the future ends at its own start (a
 * zero-length row that whoIsOnCall and the upcoming list both skip).
 */
export async function cancelOverride(env: Env, id: string, now: Date = new Date()): Promise<CancelOverrideResult> {
  const db = new D1Db(env.DB);
  const row = await db.get<{ responder: string; starts_at: string; ends_at: string }>(
    "SELECT responder, starts_at, ends_at FROM oncall_shifts WHERE id = ? AND is_override = 1",
    [id],
  );
  if (!row) return { result: "not_found" };
  const nowIso = now.toISOString();
  if (row.ends_at <= nowIso || row.ends_at <= row.starts_at) return { result: "already_ended" };
  const endsAt = row.starts_at > nowIso ? row.starts_at : nowIso;
  // Guarded on ends_at so two cancels racing each other can't both report success.
  const res = await env.DB.prepare("UPDATE oncall_shifts SET ends_at = ? WHERE id = ? AND is_override = 1 AND ends_at = ?")
    .bind(endsAt, id, row.ends_at)
    .run();
  if (!res.meta?.changes) return { result: "already_ended" };
  return { result: "cancelled", responder: row.responder, starts_at: row.starts_at, ends_at: endsAt, previous_ends_at: row.ends_at };
}

/**
 * Who is on call at `at`. An override covering `at` wins; otherwise the base
 * shift covering `at`. Shifts held by inactive responders are ignored. Returns null when nobody is scheduled (empty rotation) —
 * callers must handle this without deadlocking (fallback channel, skip escalation).
 */
export async function whoIsOnCall(
  env: Env,
  at: Date = new Date(),
): Promise<Responder | null> {
  const db = new D1Db(env.DB);
  const iso = at.toISOString();
  // Inactive (deactivated) responders are never on call: their shifts and
  // overrides are skipped, so the next covering shift wins or, if none, the
  // caller's no-one-on-call fallback applies.
  const row = await db.get<Responder>(
    `SELECT r.id, r.name, r.phone, r.active, r.sort_order
       FROM oncall_shifts s
       JOIN oncall_responders r ON r.id = s.responder
      WHERE s.starts_at <= ? AND s.ends_at > ? AND r.active = 1
      ORDER BY s.is_override DESC, s.starts_at DESC, s.created_at DESC, s.rowid DESC
      LIMIT 1`,
    [iso, iso],
  );
  return row ?? null;
}

/**
 * The next responder in rotation order after `current` — the level-1 backstop.
 * Round-robins over active responders; returns null if there is 0/1 responder.
 */
export async function nextResponder(
  env: Env,
  currentId: string,
): Promise<Responder | null> {
  const db = new D1Db(env.DB);
  const responders = await activeResponders(db);
  if (responders.length < 2) return null;
  const i = responders.findIndex((r) => r.id === currentId);
  if (i < 0) return responders[0];
  return responders[(i + 1) % responders.length];
}
