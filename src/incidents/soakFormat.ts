// Formatting for a Monitoring soak (#280). Kept apart from soak.ts so modules
// that soak.ts itself depends on can use it without an import cycle.

const MINUTE = 60_000;

/** "24 h", "90 min", "2 d": a nominal duration as people say it (one day stays "24 h"). */
export function soakDurationLabel(ms: number): string {
  const mins = Math.round(ms / MINUTE);
  if (mins % (24 * 60) === 0 && mins > 24 * 60) return `${mins / (24 * 60)} d`;
  if (mins % 60 === 0) return `${mins / 60} h`;
  return `${mins} min`;
}
