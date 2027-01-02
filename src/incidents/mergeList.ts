/**
 * Apply a person's edit to a list as it is now (#792). An editor opens on the
 * list as it was (`base`), the person ticks or unticks things (`wanted`), and
 * meanwhile someone else may have changed the stored list (`current`). Only
 * what the person changed is applied: items they added are added, items they
 * removed are removed, and everything else in `current` stays.
 */
export function mergeListChange(current: readonly string[], base: readonly string[], wanted: readonly string[]): string[] {
  const baseSet = new Set(base);
  const wantedSet = new Set(wanted);
  const out = new Set(current);
  for (const id of wanted) if (!baseSet.has(id)) out.add(id);
  for (const id of base) if (!wantedSet.has(id)) out.delete(id);
  return [...out];
}

/** Read an optional `base` list from a request body; undefined when absent, null when malformed. */
export function baseList(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) return null;
  return raw as string[];
}
