/// <reference types="@cloudflare/workers-types" />
// The one owner of writes to the `incidents` row.
//
// Incident writes come from many entry points (Slack buttons, slash commands,
// @-mentions, the web UI, MCP agents, crons, the incident DO's alarm). They are
// serialized by D1, not by the DO: every change that can race is a single
// guarded statement (compare-and-swap on the value that was read, and never on a
// resolved incident), so whichever writer lands second sees it and backs off.
// Keeping every such statement in this file is what makes that rule checkable:
// test/architecture.test.ts fails if `incidents` is written anywhere else.
//
// The one exception is src/status/internalSink.ts, the status owner: it inserts
// the row at declare and moves status / resolved_at as the lifecycle advances.
// See docs/ARCHITECTURE.md §2 ("How incident writes are serialized").

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { IncidentStatus } from "../status/types";

// ---------------------------------------------------------------------------
// Fields people change on an open incident: severity, route, regions, components.
// ---------------------------------------------------------------------------

/** Columns changed through `changeIncidentField`. */
export type IncidentField = "severity" | "routing_path" | "regions" | "components";

/** changed: applied. unchanged: already that value (or lost every retry). resolved/not_found: refused. */
export type FieldOutcome = "changed" | "unchanged" | "resolved" | "not_found";

export interface FieldChange {
  outcome: FieldOutcome;
  /** Stored value the change replaced (when one was read). */
  before?: string | null;
  /** Incident status at the time of the change (when one was read). */
  status?: IncidentStatus;
}

const MAX_ATTEMPTS = 5;

/**
 * Write the open incident's `field` only if it still holds what we read, and
 * only if the incident isn't resolved: one statement, so neither a concurrent
 * change nor a resolve can land in between. On a lost race, re-read and try
 * again. A timeline entry is written only for a change that landed, so the
 * timeline never records a change that a resolve refused.
 *
 *  - `to`: the value to store (already encoded, e.g. JSON for list columns).
 *  - `same(before)`: whether the stored value already means `to` (defaults to
 *    string equality; list columns compare their parsed, canonical form).
 *  - `timeline(before)`: body of the timeline entry for a change that landed.
 */
export async function changeIncidentField(
  env: Env,
  incidentId: string,
  field: IncidentField,
  to: string | null,
  timeline: (before: string | null) => string,
  same: (before: string | null) => boolean = (before) => before === to,
): Promise<FieldChange> {
  const db = new D1Db(env.DB);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const inc = await db.get<{ status: IncidentStatus; value: string | null }>(
      `SELECT status, ${field} AS value FROM incidents WHERE id = ?`,
      [incidentId],
    );
    if (!inc) return { outcome: "not_found" };
    // A resolved incident's fields are part of its record; don't rewrite them.
    if (inc.status === "resolved") return { outcome: "resolved", before: inc.value, status: inc.status };
    if (same(inc.value)) return { outcome: "unchanged", before: inc.value, status: inc.status };
    if (await swapIncidentField(env, incidentId, field, inc.value, to)) {
      await recordTimelineEntry(env, incidentId, timeline(inc.value), inc.status);
      return { outcome: "changed", before: inc.value, status: inc.status };
    }
  }
  return { outcome: "unchanged" };
}

/**
 * The guarded write itself: set `field` to `to` only if it still holds `from`
 * and the incident isn't resolved. False when another writer got there first.
 */
export async function swapIncidentField(
  env: Env,
  incidentId: string,
  field: IncidentField,
  from: string | null,
  to: string | null,
): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE incidents SET ${field} = ? WHERE id = ? AND status != 'resolved' AND ${field} IS ?`,
  )
    .bind(to, incidentId, from)
    .run();
  return res.meta?.changes === 1;
}

/** Append a system line to the incident timeline at the given status. */
export async function recordTimelineEntry(
  env: Env,
  incidentId: string,
  body: string,
  status: IncidentStatus,
): Promise<void> {
  await new D1Db(env.DB).run(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
    [`iu_${crypto.randomUUID()}`, incidentId, body, status, new Date().toISOString()],
  );
}

/**
 * Fields picked on the declare form, written straight after the incident row
 * is created and before anyone else can see it, so no swap is needed.
 */
export async function setDeclaredFields(
  env: Env,
  incidentId: string,
  fields: { regions?: string[]; components?: string[] },
): Promise<void> {
  const db = new D1Db(env.DB);
  if (fields.regions) {
    await db.run("UPDATE incidents SET regions = ? WHERE id = ?", [JSON.stringify(fields.regions), incidentId]);
  }
  if (fields.components) {
    await db.run("UPDATE incidents SET components = ? WHERE id = ?", [JSON.stringify(fields.components), incidentId]);
  }
}

// ---------------------------------------------------------------------------
// What the pinned card shows: latest human update, current AI summary.
// ---------------------------------------------------------------------------

export async function recordLatestUpdate(
  env: Env,
  incidentId: string,
  text: string,
  by: string | null,
): Promise<void> {
  await new D1Db(env.DB).run(
    "UPDATE incidents SET latest_update = ?, latest_update_by = ?, latest_update_at = ? WHERE id = ?",
    [text, by, new Date().toISOString(), incidentId],
  );
}

export async function recordCurrentSummary(env: Env, incidentId: string, text: string): Promise<void> {
  await new D1Db(env.DB).run(
    "UPDATE incidents SET current_summary = ?, current_summary_at = ? WHERE id = ?",
    [text, new Date().toISOString(), incidentId],
  );
}

// ---------------------------------------------------------------------------
// Monitoring soak (#280) and update reminders.
// ---------------------------------------------------------------------------

/** Start (or restart) a soak: check back at `until`. */
export async function startSoak(env: Env, incidentId: string, until: string): Promise<void> {
  await new D1Db(env.DB).run(
    "UPDATE incidents SET monitoring_until = ?, soak_prompted_at = NULL WHERE id = ?",
    [until, incidentId],
  );
}

/** End any soak (the incident left Monitoring). */
export async function clearSoak(env: Env, incidentId: string): Promise<void> {
  await new D1Db(env.DB).run(
    "UPDATE incidents SET monitoring_until = NULL, soak_prompted_at = NULL WHERE id = ? AND monitoring_until IS NOT NULL",
    [incidentId],
  );
}

/**
 * Extend an ended, prompted soak to `until`. Lands only while the incident is
 * still Monitoring and the prompt answered is still the current one, so of
 * several clicks on one prompt only the first extends (#333).
 */
export async function extendSoakIfPrompted(
  env: Env,
  incidentId: string,
  until: string,
  promptedAt: string,
): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE incidents SET monitoring_until = ?, soak_prompted_at = NULL WHERE id = ? AND status = 'monitoring' AND soak_prompted_at = ?",
  )
    .bind(until, incidentId, promptedAt)
    .run();
  return !!res.meta?.changes;
}

/** Claim the one "soak ended" prompt for this check-back time; false if another sweep has it. */
export async function claimSoakPrompt(
  env: Env,
  incidentId: string,
  monitoringUntil: string,
  nowIso: string,
): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE incidents SET soak_prompted_at = ?, last_reminded_at = ?, reminder_count = 0 WHERE id = ? AND soak_prompted_at IS NULL AND monitoring_until = ? AND status = 'monitoring'",
  )
    .bind(nowIso, nowIso, incidentId, monitoringUntil)
    .run();
  return !!res.meta?.changes;
}

/** Give back a claim whose prompt was never delivered, so the next sweep asks again. */
export async function releaseSoakPrompt(env: Env, incidentId: string, claimedAt: string): Promise<void> {
  await new D1Db(env.DB).run(
    "UPDATE incidents SET soak_prompted_at = NULL WHERE id = ? AND soak_prompted_at = ?",
    [incidentId, claimedAt],
  );
}

export async function resetReminderCount(env: Env, incidentId: string): Promise<void> {
  await new D1Db(env.DB).run("UPDATE incidents SET reminder_count = 0 WHERE id = ?", [incidentId]);
}

export async function recordReminderSent(env: Env, incidentId: string, at: string, count: number): Promise<void> {
  await new D1Db(env.DB).run(
    "UPDATE incidents SET last_reminded_at = ?, reminder_count = ? WHERE id = ?",
    [at, count, incidentId],
  );
}

// ---------------------------------------------------------------------------
// Drills.
// ---------------------------------------------------------------------------

/** Flag an incident as a drill. Idempotent. */
export async function markDrill(env: Env, incidentId: string): Promise<void> {
  await new D1Db(env.DB).run("UPDATE incidents SET is_drill = 1 WHERE id = ?", [incidentId]);
}

/** Keep a drill until `keepUntil`; false when the id isn't a drill. */
export async function keepDrillUntil(env: Env, incidentId: string, keepUntil: string): Promise<boolean> {
  const res = await env.DB.prepare("UPDATE incidents SET keep_until = ? WHERE id = ? AND is_drill = 1")
    .bind(keepUntil, incidentId)
    .run();
  return res.meta.changes > 0;
}

/** The statement that deletes a drill's row, for the purge's one-transaction batch. Never touches a real incident. */
export function deleteDrillStatement(env: Env, incidentId: string): D1PreparedStatement {
  return env.DB.prepare("DELETE FROM incidents WHERE id = ? AND is_drill = 1").bind(incidentId);
}
