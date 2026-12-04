// Skip an automatic summary that says nothing new (#219). A test incident got
// three near word-for-word "We've identified…" summaries inside a minute.

function words(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );
}

/**
 * True when `next` repeats `prev`: the same set of meaningful words, give or
 * take a couple (Jaccard similarity of at least 0.75). Two different summaries of
 * a changing incident share far fewer words than that.
 */
export function isRepeatSummary(prev: string | null | undefined, next: string): boolean {
  if (!prev) return false;
  const a = words(prev);
  const b = words(next);
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared) >= 0.75;
}
