// One rule for "overdue" (#694): a follow-up's due_at is a calendar day (the
// UTC date part; the web form stores noon UTC, the API may store midnight).
// It is due that whole day and overdue only once that day has ended.

/** The UTC calendar day (YYYY-MM-DD) of a stored due_at. */
export function dueDay(dueAt: string): string {
  return dueAt.slice(0, 10);
}

/** Whole days late: 0 on the due day, 1 on the day after, and so on. */
export function daysOverdue(dueAt: string, now: Date = new Date()): number {
  const due = Date.parse(dueDay(dueAt));
  const today = Date.parse(now.toISOString().slice(0, 10));
  if (Number.isNaN(due)) return 0;
  return Math.max(0, Math.round((today - due) / 86_400_000));
}

export function isOverdueAt(dueAt: string | null | undefined, now: Date = new Date()): boolean {
  return !!dueAt && daysOverdue(dueAt, now) >= 1;
}
