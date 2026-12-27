/**
 * Overdue = an open follow-up whose due date has passed. The one server-side
 * rule, shared by the follow-ups list and the bot's answers (#693); the web page
 * applies the same rule in `isOverdue` (web/src/lib/format.ts).
 */
export function isOverdue(done: boolean, dueAt: string | null | undefined, now: number = Date.now()): boolean {
  return !done && !!dueAt && Date.parse(dueAt) < now;
}
