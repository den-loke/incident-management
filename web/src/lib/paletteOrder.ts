// Ordering for the ⌘K palette (#758). Rows are drawn by group, so Enter, the
// arrow keys and the highlight must all use the same drawn order.

export type PaletteGroup = "Ask" | "Navigation" | "Incidents" | "Actions";

export interface OrderableRow {
  group: PaletteGroup;
  title: string;
  keywords?: string;
}

const DEFAULT_ORDER: PaletteGroup[] = ["Actions", "Incidents", "Navigation"];

/** True when the typed text appears as-is in the row (not just as scattered letters). */
function directMatch(query: string, row: OrderableRow): boolean {
  return `${row.title} ${row.keywords ?? ""}`.toLowerCase().includes(query.toLowerCase());
}

/**
 * Puts rows in the order they are drawn: Ask first when it leads (a question),
 * then groups, then Ask last. With text typed, the group holding a direct match
 * comes first, and direct matches lead inside each group, so typing a page's
 * name puts that page on top. The sort is stable.
 */
export function orderPaletteRows<T extends OrderableRow>(rows: T[], query: string): T[] {
  const q = query.trim();
  const askFirst = rows[0]?.group === "Ask";
  const direct = (r: T) => (q && directMatch(q, r) ? 0 : 1);
  const groupRank = (g: PaletteGroup) => {
    if (g === "Ask") return askFirst ? -1 : 99;
    const best = Math.min(...rows.filter((r) => r.group === g).map(direct));
    return (q ? best : 0) * 10 + DEFAULT_ORDER.indexOf(g);
  };
  return rows
    .map((r, i) => ({ r, i }))
    .sort(
      (a, b) =>
        groupRank(a.r.group) - groupRank(b.r.group) ||
        (a.r.group === "Ask" ? 0 : direct(a.r) - direct(b.r)) ||
        a.i - b.i,
    )
    .map((x) => x.r);
}
