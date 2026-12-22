/// <reference types="@cloudflare/workers-types" />
// Affected regions for incidents and maintenance windows.
//
// One of the few optional settings (NORTH_STAR invariant 1, #465): the list
// lives in the `regions` table, seeded with the regions LOKE runs separate
// platforms in, and the team can add, rename, reorder and archive regions on
// the web settings page. Nobody has to visit it: the seeded list is the default.
//
// Stored per row as a JSON array of ids; an EMPTY list means "all regions"
// (including any added later), so existing rows and anything declared without
// picking regions read as all. An archived region drops out of the pickers and
// out of "all", but rows that already name it still show it by name.
//
// Pickers are built synchronously (Slack modal views, MCP schemas), so the list
// is cached in the isolate and refreshed from D1 at the Worker's entry points
// at most every CACHE_MS, the way the severity definitions are (#383).

import type { Env } from "../env";
import { changeByLabel, changeByPlainLabel, escapeMrkdwn, type ChangeBy } from "../slack/escape";
import { changeIncidentField, type FieldOutcome } from "./store";

export interface Region {
  id: string;
  label: string;
  /** Archived: hidden from pickers and from "all", still named on old rows. */
  archived: boolean;
}

/** The seeded defaults (migration 0050), used until the table has been read. */
export const DEFAULT_REGIONS: readonly Region[] = [
  { id: "au", label: "Australia", archived: false },
  { id: "sg", label: "Singapore", archived: false },
  { id: "uk", label: "UK", archived: false },
  { id: "us", label: "USA", archived: false },
];

export type RegionId = string;

const CACHE_MS = 30_000;
let cached: readonly Region[] = DEFAULT_REGIONS;
let loadedAt = 0;

/** Every region in order, archived ones included (for naming stored rows). */
export function allRegions(): readonly Region[] {
  return cached;
}

/** The regions people can pick, in order. */
export function activeRegions(): readonly Region[] {
  return cached.filter((r) => !r.archived);
}

/**
 * Reload the list from D1 when the cache is older than CACHE_MS (or `force`).
 * Never throws: on a DB error the last known (or default) list stays, because
 * a picker must still open.
 */
export async function refreshRegions(env: Pick<Env, "DB">, force = false): Promise<void> {
  if (!force && Date.now() - loadedAt < CACHE_MS) return;
  try {
    const r = await env.DB.prepare("SELECT id, label, archived_at FROM regions ORDER BY position, id").all<{
      id: string;
      label: string;
      archived_at: string | null;
    }>();
    const rows = r.results ?? [];
    if (rows.length > 0) cached = rows.map((x) => ({ id: x.id, label: x.label, archived: Boolean(x.archived_at) }));
    loadedAt = Date.now();
  } catch {
    /* keep what we have */
  }
}

/** Forget the cache (tests). */
export function __resetRegionsCache(): void {
  cached = DEFAULT_REGIONS;
  loadedAt = 0;
}

/** A region people can pick now (any case). */
export function isRegionId(v: unknown): v is RegionId {
  return typeof v === "string" && activeRegions().some((r) => r.id === v.toLowerCase());
}

/**
 * Normalise untrusted input (array of ids, any case) to a canonical region list:
 * active ids only, de-duplicated, in list order. Picking every active region is
 * the same as picking none, so that collapses to [] (all).
 */
export function parseRegions(v: unknown): RegionId[] {
  if (!Array.isArray(v)) return [];
  const want = new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()));
  const active = activeRegions();
  const out = active.filter((r) => want.has(r.id)).map((r) => r.id);
  return out.length === active.length ? [] : out;
}

/**
 * Read a stored JSON column back into a region list ([] = all). Keeps archived
 * regions the row already names (so they still show), drops unknown ids, and
 * never collapses: a stored list means exactly those regions.
 */
export function readRegions(stored: string | null | undefined): RegionId[] {
  if (!stored) return [];
  try {
    const v = JSON.parse(stored);
    if (!Array.isArray(v)) return [];
    const want = new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()));
    return allRegions()
      .filter((r) => want.has(r.id))
      .map((r) => r.id);
  } catch {
    return [];
  }
}

/** "All regions", or e.g. "Australia, UK". */
export function regionsLabel(regions: readonly RegionId[]): string {
  if (regions.length === 0) return "All regions";
  return regions.map((id) => allRegions().find((r) => r.id === id)?.label ?? id).join(", ");
}

/**
 * regionsLabel escaped for Slack mrkdwn (#473). Region labels are typed by any
 * signed-in member on the settings page, so a label like "<!here> EU" must show
 * literally and ping nobody, the way component labels and incident names do.
 * Use this wherever region labels reach Slack; keep regionsLabel for plain text
 * (timeline, web, MCP).
 */
export function regionsMrkdwn(regions: readonly RegionId[]): string {
  return escapeMrkdwn(regionsLabel(regions));
}

/**
 * Set an open incident's affected regions. Records the change on the timeline,
 * refreshes the pinned Slack dashboard and says so in the channel (same shape
 * as a severity change). The write is a compare-and-swap (#416), so concurrent
 * changes can't both announce from the same value, and a resolved incident's
 * regions are left alone.
 */
export async function setIncidentRegions(
  env: Env,
  incidentId: string,
  regions: RegionId[],
  actor?: string,
  /** `agent`: name of the MCP agent that changed it, named in the notice and the timeline (#304). */
  opts: { announce?: boolean; agent?: ChangeBy } = {},
): Promise<FieldOutcome> {
  const next = parseRegions(regions);
  const change = await changeIncidentField(
    env,
    incidentId,
    "regions",
    JSON.stringify(next),
    () => `Affected regions set to ${regionsLabel(next)}${opts.agent ? ` by ${changeByPlainLabel(opts.agent)}` : ""}.`,
    (stored) => readRegions(stored).join(",") === next.join(","),
  );
  if (change.outcome !== "changed") return change.outcome;
  const before = readRegions(change.before);

  if (opts.announce === false) return "changed";
  try {
    const { refreshDashboard, announceInChannel } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
    const user = actor?.replace(/^web:/, "");
    const by = opts.agent
      ? ` by ${changeByLabel(opts.agent)}`
      : user && /^[UW][A-Z0-9]{6,}$/.test(user) ? ` by <@${user}>` : "";
    await announceInChannel(
      env,
      incidentId,
      `:earth_asia: Affected regions changed from *${regionsMrkdwn(before)}* to *${regionsMrkdwn(next)}*${by}.`,
    );
  } catch {
    /* non-fatal */
  }
  return "changed";
}
