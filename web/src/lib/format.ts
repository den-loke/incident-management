// The one place dates are formatted, so every page reads the same (#217):
// "1 Dec, 2:10 pm", with the year only when it is not the current year.
// Built from fixed names, not Intl, because locales disagree ("June", "Sept").

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function datePart(d: Date): string {
  const year = d.getFullYear() === new Date().getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
}

/** "1 Dec, 2:10 pm" / "1 Dec 2025, 2:10 pm"; `weekday` adds "Tue " in front. Unparseable input is returned as-is. */
export function fmt(iso: string, opts: { weekday?: boolean } = {}): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const h = d.getHours();
  const time = `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
  return `${opts.weekday ? `${DAYS[d.getDay()]} ` : ""}${datePart(d)}, ${time}`;
}

/** "1 Dec" / "1 Dec 2025" for date-only places. */
export function fmtDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : datePart(d);
}

/**
 * A follow-up's due date is a calendar day (#694): the UTC date part, never
 * converted to the viewer's zone. "15 Jan" / "15 Jan 2027" (year when not the
 * current year). Unparseable input is returned as-is.
 */
export function fmtDueDay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  const month = MONTHS[Number(m[2]) - 1];
  if (!month) return iso;
  const year = Number(m[1]) === new Date().getFullYear() ? "" : ` ${m[1]}`;
  return `${Number(m[3])} ${month}${year}`;
}

/** Seconds as "45s", "12m", "1h 33m", "2d 3h": the one duration style on the Insights page. */
export function fmtSeconds(seconds: number | null): string {
  if (seconds == null) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

/** Overdue = open and the due day (UTC date part) has ended; same rule as the API's `overdue` (src/postmortem/due.ts). */
export function isOverdue(item: { done: boolean; due_at?: string | null }, now = Date.now()): boolean {
  if (item.done || !item.due_at) return false;
  const due = Date.parse(item.due_at.slice(0, 10));
  return !Number.isNaN(due) && Date.parse(new Date(now).toISOString().slice(0, 10)) > due;
}

/**
 * identified_at when it marks a real move to identified, else null. The server
 * stamps identified_at on the first move to identified *or beyond*, so an
 * incident resolved straight from investigating has identified_at ==
 * resolved_at; that is not an identification (#527, same rule as #521).
 */
export function realIdentifiedAt(incident: {
  identified_at: string | null;
  resolved_at: string | null;
}): string | null {
  const { identified_at, resolved_at } = incident;
  if (!identified_at) return null;
  if (resolved_at && new Date(identified_at).getTime() === new Date(resolved_at).getTime()) {
    return null;
  }
  return identified_at;
}

/** Where the Post update status list starts (#754): the incident's own status, so a plain update leaves it alone. */
export function startingStatus(current?: string | null): "investigating" | "identified" | "monitoring" {
  return current === "identified" || current === "monitoring" ? current : "investigating";
}
