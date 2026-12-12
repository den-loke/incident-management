/// <reference types="@cloudflare/workers-types" />
// Affected regions for incidents and maintenance windows.
//
// A fixed list in code (NORTH_STAR: no config surfaces), matching the regions
// LOKE runs separate platforms in. Stored per row as a JSON array of ids; an
// EMPTY list means "all regions", so existing rows and anything declared
// without picking regions read as all.

import type { Env } from "./env";
import { changeByLabel, changeByPlainLabel, type ChangeBy } from "./slack/escape";
import { changeIncidentField, type FieldOutcome } from "./incidents/store";

export const REGIONS = [
  { id: "au", label: "Australia" },
  { id: "sg", label: "Singapore" },
  { id: "uk", label: "UK" },
  { id: "us", label: "USA" },
] as const;

export type RegionId = (typeof REGIONS)[number]["id"];

const IDS = new Set<string>(REGIONS.map((r) => r.id));

export function isRegionId(v: unknown): v is RegionId {
  return typeof v === "string" && IDS.has(v.toLowerCase());
}

/**
 * Normalise untrusted input (array of ids, any case) to a canonical region list:
 * known ids only, de-duplicated, in REGIONS order. Picking every region is the
 * same as picking none, so that collapses to [] (all).
 */
export function parseRegions(v: unknown): RegionId[] {
  if (!Array.isArray(v)) return [];
  const want = new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()));
  const out = REGIONS.filter((r) => want.has(r.id)).map((r) => r.id);
  return out.length === REGIONS.length ? [] : out;
}

/** Read a stored JSON column back into a region list ([] = all). */
export function readRegions(stored: string | null | undefined): RegionId[] {
  if (!stored) return [];
  try {
    return parseRegions(JSON.parse(stored));
  } catch {
    return [];
  }
}

/** "All regions", or e.g. "Australia, UK". */
export function regionsLabel(regions: readonly RegionId[]): string {
  if (regions.length === 0) return "All regions";
  return regions.map((id) => REGIONS.find((r) => r.id === id)?.label ?? id).join(", ");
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
    const { refreshDashboard, announceInChannel } = await import("./incidents/dashboard");
    await refreshDashboard(env, incidentId);
    const user = actor?.replace(/^web:/, "");
    const by = opts.agent
      ? ` by ${changeByLabel(opts.agent)}`
      : user && /^[UW][A-Z0-9]{6,}$/.test(user) ? ` by <@${user}>` : "";
    await announceInChannel(
      env,
      incidentId,
      `:earth_asia: Affected regions changed from *${regionsLabel(before)}* to *${regionsLabel(next)}*${by}.`,
    );
  } catch {
    /* non-fatal */
  }
  return "changed";
}
