/// <reference types="@cloudflare/workers-types" />
// Affected regions for incidents and maintenance windows.
//
// A fixed list in code (NORTH_STAR: no config surfaces), matching the regions
// LOKE runs separate platforms in. Stored per row as a JSON array of ids; an
// EMPTY list means "all regions", so existing rows and anything declared
// without picking regions read as all.

import type { Env } from "./env";
import { changeByLabel, changeByPlainLabel, type ChangeBy } from "./slack/escape";
import { D1Db } from "./status/d1";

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
 * Set an incident's affected regions. Records the change on the timeline,
 * refreshes the pinned Slack dashboard and says so in the channel (same shape
 * as a severity change). Returns false if the incident doesn't exist.
 */
export async function setIncidentRegions(
  env: Env,
  incidentId: string,
  regions: RegionId[],
  actor?: string,
  /** `agent`: name of the MCP agent that changed it, named in the notice and the timeline (#304). */
  opts: { announce?: boolean; agent?: ChangeBy } = {},
): Promise<boolean> {
  const db = new D1Db(env.DB);
  const inc = await db.get<{ status: string; regions: string }>(
    "SELECT status, regions FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return false;
  const before = readRegions(inc.regions);
  const next = parseRegions(regions);
  if (before.join(",") === next.join(",")) return true;

  await db.run("UPDATE incidents SET regions = ? WHERE id = ?", [JSON.stringify(next), incidentId]);
  await db.run(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
    [`iu_${crypto.randomUUID()}`, incidentId, `Affected regions set to ${regionsLabel(next)}${opts.agent ? ` by ${changeByPlainLabel(opts.agent)}` : ""}.`, inc.status, new Date().toISOString()],
  );

  if (opts.announce === false) return true;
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
  return true;
}
