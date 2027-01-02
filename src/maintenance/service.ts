/// <reference types="@cloudflare/workers-types" />
// Scheduled maintenance. See ROADMAP.md → "Scheduled maintenance".
//
// A maintenance window is planned, has a start/end, and flips its affected
// components to 'under_maintenance' for the window — distinct from an incident
// (no post-mortem, no Slack incident channel). Activation/completion is
// cron-driven (reconcileMaintenance on the 1-min sweep), so it never needs a
// live timer and survives restarts. Single-tenant, opinionated: one fixed
// window shape, no recurrence builder.

import { parseRegions, readRegions, type RegionId } from "../incidents/regions";
import type { Env } from "../env";
import { auditSystem } from "../audit/log";
import { D1Db } from "../status/d1";
import { InternalStatusSink } from "../status/internalSink";

export type MaintenanceStatus = "scheduled" | "active" | "completed" | "cancelled";

export interface MaintenanceWindow {
  id: string;
  title: string;
  body: string | null;
  components: string[]; // component ids
  /** Affected regions; [] = all regions. */
  regions: RegionId[];
  starts_at: string;
  ends_at: string;
  status: MaintenanceStatus;
  created_at: string;
}

interface MaintenanceRow {
  id: string;
  title: string;
  body: string | null;
  components: string; // JSON
  regions?: string; // JSON
  starts_at: string;
  ends_at: string;
  status: MaintenanceStatus;
  created_at: string;
}

function uid(): string {
  return `mw_${crypto.randomUUID()}`;
}
function nowIso(): string {
  return new Date().toISOString();
}

function hydrate(row: MaintenanceRow): MaintenanceWindow {
  let components: string[] = [];
  try {
    const parsed = JSON.parse(row.components) as unknown;
    if (Array.isArray(parsed)) components = parsed.filter((c): c is string => typeof c === "string");
  } catch {
    /* leave empty */
  }
  return { ...row, components, regions: readRegions(row.regions) };
}

export interface ScheduleMaintenanceInput {
  title: string;
  body?: string;
  components?: string[];
  regions?: RegionId[];
  starts_at: string; // ISO
  ends_at: string; // ISO
}

/** Schedule a maintenance window. Validates start<end; components optional. */
export async function scheduleMaintenance(
  env: Env,
  input: ScheduleMaintenanceInput,
): Promise<MaintenanceWindow> {
  const id = uid();
  const components = JSON.stringify(input.components ?? []);
  const regions = parseRegions(input.regions);
  // Stored times are compared as text against toISOString() everywhere, so an
  // offset or loose date format must become the same UTC form first (#297).
  const startsAt = new Date(input.starts_at).toISOString();
  const endsAt = new Date(input.ends_at).toISOString();
  await new D1Db(env.DB).run(
    `INSERT INTO maintenance_windows (id, title, body, components, regions, starts_at, ends_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled')`,
    [id, input.title, input.body ?? null, components, JSON.stringify(regions), startsAt, endsAt],
  );
  return {
    id,
    title: input.title,
    body: input.body ?? null,
    components: input.components ?? [],
    regions,
    starts_at: startsAt,
    ends_at: endsAt,
    status: "scheduled",
    created_at: nowIso(),
  };
}

/** List windows that are not yet completed/cancelled, plus recently completed. */
export async function listMaintenance(env: Env, limit = 25): Promise<MaintenanceWindow[]> {
  const rows = await new D1Db(env.DB).all<MaintenanceRow>(
    `SELECT * FROM maintenance_windows
      ORDER BY (status IN ('scheduled','active')) DESC, starts_at DESC
      LIMIT ?`,
    [limit],
  );
  return rows.map(hydrate);
}

/** Move a window from the status we read to `to`. False when someone else changed it first. */
async function moveStatus(env: Env, id: string, from: MaintenanceStatus, to: MaintenanceStatus): Promise<boolean> {
  const res = await env.DB.prepare("UPDATE maintenance_windows SET status = ? WHERE id = ? AND status = ?")
    .bind(to, id, from)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * Claim the status change, then update the components (#797). The claim comes
 * first so a cancel and the sweep racing each other can't both act on the same
 * status. If the component update throws, the claim is given back so the next
 * sweep (or another click on Cancel) tries again.
 */
async function transition(
  env: Env,
  w: MaintenanceWindow,
  to: MaintenanceStatus,
  applyComponents: () => Promise<void>,
): Promise<boolean> {
  if (!(await moveStatus(env, w.id, w.status, to))) return false;
  try {
    await applyComponents();
  } catch (err) {
    await moveStatus(env, w.id, to, w.status);
    throw err;
  }
  return true;
}

async function getWindow(env: Env, id: string): Promise<MaintenanceWindow | null> {
  const row = await new D1Db(env.DB).get<MaintenanceRow>("SELECT * FROM maintenance_windows WHERE id = ?", [id]);
  return row ? hydrate(row) : null;
}

/** Cancel a scheduled/active window and restore its components. */
export async function cancelMaintenance(env: Env, id: string): Promise<boolean> {
  // A lost claim means the sweep moved the window after we read it: read it again
  // and cancel from its new status. Status only moves forward, so this ends quickly.
  for (let attempt = 0; attempt < 5; attempt++) {
    const w = await getWindow(env, id);
    if (!w || w.status === "completed" || w.status === "cancelled") return false;
    const wasActive = w.status === "active";
    const cancelled = await transition(env, w, "cancelled", async () => {
      if (wasActive) await restoreComponents(env, w);
    });
    if (cancelled) return true;
  }
  throw new Error(`maintenance window ${id} kept changing while it was being cancelled`);
}

async function setComponents(env: Env, ids: string[], status: "under_maintenance" | "operational"): Promise<void> {
  const sink = new InternalStatusSink(new D1Db(env.DB));
  for (const cid of ids) {
    await sink.setComponentStatus(cid, status);
  }
}
async function activateComponents(env: Env, w: MaintenanceWindow): Promise<void> {
  await setComponents(env, w.components, "under_maintenance");
}
async function restoreComponents(env: Env, w: MaintenanceWindow): Promise<void> {
  // On completion, restore to operational. (Single-tenant: we don't snapshot the
  // prior per-component status; operational is the correct post-maintenance state.)
  // A component another still-active window covers stays under maintenance until
  // that window ends too.
  const others = await new D1Db(env.DB).all<MaintenanceRow>(
    "SELECT * FROM maintenance_windows WHERE status = 'active' AND id != ?",
    [w.id],
  );
  const stillCovered = new Set(others.flatMap((o) => hydrate(o).components));
  await setComponents(env, w.components.filter((c) => !stillCovered.has(c)), "operational");
}

/**
 * Cron reconcile: activate windows whose start has passed, complete windows whose
 * end has passed. Idempotent — flips components only on the transition. Called on
 * the 1-min sweep alongside escalation.
 */
export async function reconcileMaintenance(
  env: Env,
  now: Date = new Date(),
): Promise<{ activated: number; completed: number }> {
  const db = new D1Db(env.DB);
  const iso = now.toISOString();
  let activated = 0;
  let completed = 0;

  // scheduled → active (start reached, end not yet)
  const toActivate = await db.all<MaintenanceRow>(
    "SELECT * FROM maintenance_windows WHERE status = 'scheduled' AND starts_at <= ? AND ends_at > ?",
    [iso, iso],
  );
  for (const row of toActivate) {
    const w = hydrate(row);
    if (!(await transition(env, w, "active", () => activateComponents(env, w)))) continue;
    // Cancelled while its components were being marked: the cancel may have
    // restored them before the last one was marked, so restore them again (#797).
    if ((await getWindow(env, w.id))?.status !== "active") {
      await restoreComponents(env, w);
      continue;
    }
    await auditSystem(env, "maintenance", "maintenance.activate", { type: "maintenance", id: w.id });
    activated++;
  }

  // scheduled|active → completed (end reached)
  const toComplete = await db.all<MaintenanceRow>(
    "SELECT * FROM maintenance_windows WHERE status IN ('scheduled','active') AND ends_at <= ?",
    [iso],
  );
  for (const row of toComplete) {
    const w = hydrate(row);
    // If it activated components (or would have), restore them now.
    if (!(await transition(env, w, "completed", () => restoreComponents(env, w)))) continue;
    await auditSystem(env, "maintenance", "maintenance.complete", { type: "maintenance", id: w.id });
    completed++;
  }

  return { activated, completed };
}
