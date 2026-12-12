/// <reference types="@cloudflare/workers-types" />
// Which planned maintenance windows matter to an incident (#286).
//
// "Was this the maintenance?" is the first question after an outage that
// starts during planned work. A window matters to an incident when it overlaps
// the incident (declared → resolved, or now while open), or ended in the hour
// before the incident was declared. Read-only over the existing
// maintenance_windows table: no config, no new state.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { readRegions } from "../incidents/regions";
import { readComponentIds } from "../incidents/incidentComponents";
import type { MaintenanceStatus } from "./service";

/** A window that ended this long before the declare still counts as recent. */
export const RECENT_MAINTENANCE_MS = 60 * 60 * 1000;

/** A maintenance window as stored (components / regions are JSON arrays). */
export interface MaintenanceWindowRow {
  id: string;
  title: string;
  components: string | null;
  regions?: string | null;
  starts_at: string;
  ends_at: string;
  status: MaintenanceStatus;
}

/** The part of an incident that decides which windows matter to it. */
export interface IncidentSpan {
  created_at: string;
  resolved_at?: string | null;
  /** Stored JSON, or already-parsed ids. */
  regions?: string | string[] | null;
  components?: string | string[] | null;
}

/** One window that matters to an incident, ready to show. */
export interface IncidentMaintenance {
  id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  /** Running at the time this was read (as opposed to already finished). */
  in_progress: boolean;
  /** Region ids; [] = all regions. */
  regions: string[];
  /** Component ids; [] = none named. */
  components: string[];
}

function ids(v: string | string[] | null | undefined, read: (s: string | null | undefined) => string[]): string[] {
  return Array.isArray(v) ? v : read(v);
}

/** Both sides name something and nothing is shared. An empty side matches everything. */
function disjoint(a: string[], b: string[]): boolean {
  return a.length > 0 && b.length > 0 && !a.some((x) => b.includes(x));
}

/**
 * The windows that matter to one incident, oldest first. Cancelled windows are
 * left out (the table does not record when a window was cancelled, so we can't
 * tell whether it ever ran). With `narrow` (the default) a window is dropped
 * when both it and the incident name regions, or both name components, and
 * they share none.
 */
export function maintenanceForIncident(
  windows: MaintenanceWindowRow[],
  incident: IncidentSpan,
  now: Date = new Date(),
  opts: { narrow?: boolean } = {},
): IncidentMaintenance[] {
  const narrow = opts.narrow ?? true;
  const declared = Date.parse(incident.created_at);
  if (!Number.isFinite(declared)) return [];
  const resolved = incident.resolved_at ? Date.parse(incident.resolved_at) : NaN;
  const until = Number.isFinite(resolved) ? resolved : now.getTime();
  const incRegions = ids(incident.regions, readRegions);
  const incComponents = ids(incident.components, readComponentIds);

  const out: IncidentMaintenance[] = [];
  for (const w of windows) {
    if (w.status === "cancelled") continue;
    const start = Date.parse(w.starts_at);
    const end = Date.parse(w.ends_at);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (start > until || end < declared - RECENT_MAINTENANCE_MS) continue;
    const regions = readRegions(w.regions);
    const components = readComponentIds(w.components);
    if (narrow && (disjoint(regions, incRegions) || disjoint(components, incComponents))) continue;
    out.push({
      id: w.id,
      title: w.title,
      starts_at: w.starts_at,
      ends_at: w.ends_at,
      in_progress: w.status !== "completed" && start <= now.getTime() && now.getTime() < end,
      regions,
      components,
    });
  }
  return out.sort((a, b) => a.starts_at.localeCompare(b.starts_at));
}

/**
 * Every window that could matter to incidents declared at or after `earliest`
 * (one query; the per-incident filter is maintenanceForIncident). Timestamps
 * are stored as ISO strings, so they compare as text. Newest first, so the cap
 * drops the oldest windows when there are very many.
 */
export async function loadMaintenanceRows(env: Env, earliest: string): Promise<MaintenanceWindowRow[]> {
  const t = Date.parse(earliest);
  if (!Number.isFinite(t)) return [];
  const cutoff = new Date(t - RECENT_MAINTENANCE_MS).toISOString();
  return new D1Db(env.DB).all<MaintenanceWindowRow>(
    `SELECT id, title, components, regions, starts_at, ends_at, status
       FROM maintenance_windows
      WHERE status != 'cancelled' AND ends_at >= ?
      ORDER BY starts_at DESC
      LIMIT 200`,
    [cutoff],
  );
}

/** The windows that matter to one incident. Never throws: this is a hint, not a gate. */
export async function loadIncidentMaintenance(
  env: Env,
  incident: IncidentSpan,
  opts: { narrow?: boolean } = {},
): Promise<IncidentMaintenance[]> {
  try {
    return maintenanceForIncident(await loadMaintenanceRows(env, incident.created_at), incident, new Date(), opts);
  } catch {
    return [];
  }
}
