const TEXT_FIELDS = ["summary", "impact", "root_cause", "contributing_factors"] as const;
type TextField = (typeof TEXT_FIELDS)[number];

/** The parts of a post-mortem people edit; both the stored one and an open edit fit. */
export type PostmortemText = Record<TextField, string> & { action_items: { description: string }[] };

/** What is stored now, only where it differs from what is being typed. Empty text is "". */
export interface SavedDifferences {
  text: Partial<Record<TextField, string>>;
  /** Every stored action item, when the two lists differ. */
  actionItems?: string[];
}

/**
 * What saving `edit` over `saved` would replace, so a person can read it first
 * (#772). Items are compared by text, in order, the way the page lists them.
 */
export function savedDifferences(saved: PostmortemText, edit: PostmortemText): SavedDifferences {
  const out: SavedDifferences = { text: {} };
  for (const key of TEXT_FIELDS) {
    if (saved[key] !== edit[key]) out.text[key] = saved[key];
  }
  const stored = saved.action_items.map((a) => a.description);
  const typed = edit.action_items.map((a) => a.description);
  if (stored.length !== typed.length || stored.some((d, i) => d !== typed[i])) out.actionItems = stored;
  return out;
}
