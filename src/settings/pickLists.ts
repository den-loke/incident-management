/// <reference types="@cloudflare/workers-types" />
// Editable pick lists (#465): the affected regions and the status-page
// components. Two of the few optional settings (NORTH_STAR invariant 1): both
// are seeded (migrations 0025 and 0050), so nobody has to visit the settings
// page, and any signed-in member can add, rename, reorder or archive items.
//
// Rules shared by both lists:
//  - Ids never change and are never reused. Rename changes the label only, so
//    every stored JSON array, and the Statuspage mirror's component ids, keep
//    pointing at the same thing.
//  - Nothing is deleted. Removing an item archives it: it leaves the pickers
//    (and, for regions, the "all regions" set) but rows that already name it
//    still show its name. It can be restored.
//  - Archiving never touches a component's stored status, so whatever the
//    status page already shows for it stays as it is.
//
// The web route records every change in the audit log; this module only
// reads and writes the tables.

import type { Env } from "../env";
import { refreshRegions } from "../incidents/regions";
import { compareKey, visibleText } from "../incidents/visibleText";

export type PickListKind = "regions" | "components";

export const PICK_LIST_KINDS: readonly PickListKind[] = ["regions", "components"];
export const LABEL_MAX = 60;
/** A generous cap: these are short lists, and a picker of hundreds is a mistake. */
export const ITEMS_MAX = 50;

export function isPickListKind(v: unknown): v is PickListKind {
  return v === "regions" || v === "components";
}

interface Table {
  table: string;
  label: string;
  /** New ids: prefix + slug of the label. */
  prefix: string;
  /** Singular, for audit actions (region.add, component.rename ...). */
  noun: string;
}

const TABLES: Record<PickListKind, Table> = {
  regions: { table: "regions", label: "label", prefix: "", noun: "region" },
  components: { table: "components", label: "name", prefix: "cmp_", noun: "component" },
};

export function auditNoun(kind: PickListKind): string {
  return TABLES[kind].noun;
}

export interface PickListItem {
  id: string;
  label: string;
  position: number;
  archived: boolean;
  archived_at: string | null;
}

/** Every item in order, archived ones included. */
export async function listItems(env: Pick<Env, "DB">, kind: PickListKind): Promise<PickListItem[]> {
  const t = TABLES[kind];
  const r = await env.DB.prepare(
    `SELECT id, ${t.label} AS label, position, archived_at FROM ${t.table} ORDER BY position, ${t.label}`,
  ).all<{ id: string; label: string; position: number; archived_at: string | null }>();
  return (r.results ?? []).map((x) => ({ ...x, archived: Boolean(x.archived_at) }));
}

/** One line, whitespace collapsed, 1..LABEL_MAX characters; else an error code. */
export function cleanLabel(v: unknown): string | { error: string } {
  if (typeof v !== "string") return { error: "label_required" };
  // Zero-width characters don't count as text (#513): a label of only those
  // is empty, and one at either end can't dodge the duplicate check.
  const label = visibleText(v.replace(/\s+/g, " "));
  if (!label) return { error: "label_required" };
  if (label.length > LABEL_MAX) return { error: "label_too_long" };
  return label;
}

/** Labels match ignoring case and zero-width characters anywhere (#515). */
function sameLabel(a: string, b: string): boolean {
  return compareKey(a).toLowerCase() === compareKey(b).toLowerCase();
}

function slug(label: string): string {
  return label
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
}

async function afterChange(env: Pick<Env, "DB">, kind: PickListKind): Promise<void> {
  if (kind === "regions") await refreshRegions(env, true);
}

export type ListOutcome<T> = { ok: T } | { error: string; status?: number };

/**
 * Add an item at the end of its list. The id is made from the label and never
 * clashes with an existing id (archived ones included), so ids are never reused.
 * A label that matches an existing item's (any case) is refused, so a picker
 * never shows two of the same name.
 */
export async function addItem(
  env: Pick<Env, "DB">,
  kind: PickListKind,
  rawLabel: unknown,
  actor: string,
): Promise<ListOutcome<PickListItem>> {
  const label = cleanLabel(rawLabel);
  if (typeof label !== "string") return label;
  const t = TABLES[kind];
  const items = await listItems(env, kind);
  if (items.length >= ITEMS_MAX) return { error: "too_many_items" };
  if (items.some((i) => sameLabel(i.label, label))) return { error: "duplicate_label", status: 409 };
  const taken = new Set(items.map((i) => i.id));
  const base = `${t.prefix}${slug(label) || "item"}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
  const position = items.reduce((max, i) => Math.max(max, i.position), -1) + 1;
  const now = new Date().toISOString();
  try {
    if (kind === "regions") {
      await env.DB.prepare("INSERT INTO regions (id, label, position, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)")
        .bind(id, label, position, actor, now)
        .run();
    } else {
      await env.DB.prepare("INSERT INTO components (id, name, status, updated_at, position) VALUES (?, ?, 'operational', ?, ?)")
        .bind(id, label, now, position)
        .run();
    }
  } catch (err) {
    // A parallel add of the same label got in between the check above and this
    // insert and took the id: that is a duplicate, not a server error.
    if (/UNIQUE constraint failed/i.test(String((err as Error)?.message ?? err))) {
      return { error: "duplicate_label", status: 409 };
    }
    throw err;
  }
  await afterChange(env, kind);
  return { ok: { id, label, position, archived: false, archived_at: null } };
}

export interface ItemChange {
  item: PickListItem;
  before: PickListItem;
  /** What changed: a rename, an archive or a restore (one request can do several). */
  renamed: boolean;
  archived: boolean;
  restored: boolean;
}

/**
 * Rename (label only) and/or archive or restore one item. The id never
 * changes. Archiving leaves a component's status untouched.
 */
export async function updateItem(
  env: Pick<Env, "DB">,
  kind: PickListKind,
  id: string,
  patch: { label?: unknown; archived?: boolean },
  actor: string,
): Promise<ListOutcome<ItemChange>> {
  const t = TABLES[kind];
  const items = await listItems(env, kind);
  const before = items.find((i) => i.id === id);
  if (!before) return { error: "not_found", status: 404 };
  let label = before.label;
  if (patch.label !== undefined) {
    const l = cleanLabel(patch.label);
    if (typeof l !== "string") return l;
    if (items.some((i) => i.id !== id && sameLabel(i.label, l))) {
      return { error: "duplicate_label", status: 409 };
    }
    label = l;
  }
  const archived = patch.archived ?? before.archived;
  // Archiving the last active item would leave the picker empty.
  if (archived && !before.archived && items.filter((i) => !i.archived).length <= 1) {
    return { error: "last_active_item" };
  }
  const now = new Date().toISOString();
  const archivedAt = archived ? (before.archived_at ?? now) : null;
  if (kind === "regions") {
    await env.DB.prepare("UPDATE regions SET label = ?, archived_at = ?, updated_by = ?, updated_at = ? WHERE id = ?")
      .bind(label, archivedAt, actor, now, id)
      .run();
  } else {
    // Only name and archived_at: the stored status (what the status page and
    // the mirror show) is left exactly as it is.
    await env.DB.prepare(`UPDATE ${t.table} SET ${t.label} = ?, archived_at = ? WHERE id = ?`).bind(label, archivedAt, id).run();
  }
  await afterChange(env, kind);
  const item = { ...before, label, archived, archived_at: archivedAt };
  return {
    ok: {
      item,
      before,
      renamed: label !== before.label,
      archived: archived && !before.archived,
      restored: !archived && before.archived,
    },
  };
}

/**
 * Reorder a list. `ids` must name every item (archived ones included) exactly
 * once, so a stale page can't silently drop an item from the order.
 */
export async function reorderItems(
  env: Pick<Env, "DB">,
  kind: PickListKind,
  ids: unknown,
  actor: string,
): Promise<ListOutcome<{ before: string[]; after: string[] }>> {
  const items = await listItems(env, kind);
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) return { error: "ids_required" };
  const want = ids as string[];
  const have = new Set(items.map((i) => i.id));
  if (want.length !== items.length || new Set(want).size !== want.length || want.some((id) => !have.has(id))) {
    return { error: "ids_must_list_every_item" };
  }
  const t = TABLES[kind];
  const now = new Date().toISOString();
  const stmts = want.map((id, position) =>
    kind === "regions"
      ? env.DB.prepare("UPDATE regions SET position = ?, updated_by = ?, updated_at = ? WHERE id = ?").bind(position, actor, now, id)
      : env.DB.prepare(`UPDATE ${t.table} SET position = ? WHERE id = ?`).bind(position, id),
  );
  if (stmts.length) await env.DB.batch(stmts);
  await afterChange(env, kind);
  return { ok: { before: items.map((i) => i.id), after: want } };
}
