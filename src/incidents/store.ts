/// <reference types="@cloudflare/workers-types" />
// The one owner of writes to the `incidents` row (#416, #417). Every UPDATE,
// INSERT or DELETE on `incidents` lives here, as a named function, except the
// lifecycle insert and status/timestamp bookkeeping that src/status/internalSink.ts
// owns by design. test/architecture.test.ts enforces it; docs/ARCHITECTURE.md §2
// explains how the writes are serialized.
//
// Guarded writes to one column of an open incident (#416).
//
// A change is a compare-and-swap: the UPDATE only lands if the column still
// holds what we read AND the incident isn't resolved, in one statement, so
// neither a concurrent change nor a resolve can slip in between. On a lost race
// we re-read and try again (bounded). The timeline entry is written only for a
// change that actually landed, so callers can announce it knowing the "from"
// value is the one they really replaced.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { IncidentSeverity, IncidentStatus, RoutingPath } from "../status/types";

/** Columns changed through `changeIncidentField`. A fixed list: the name is interpolated into SQL. */
export type IncidentField = "regions" | "components";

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
 * Write the open incident's `field` only if it still holds what we read and the
 * incident isn't resolved, retrying a lost race a few times.
 *
 *  - `to`: the value to store (already encoded, e.g. JSON for list columns).
 *  - `timeline(before)`: body of the timeline entry for a change that landed.
 *  - `same(before)`: whether the stored value already means `to` (defaults to
 *    string equality; list columns compare their parsed, canonical form).
 */
export async function changeIncidentField(
  env: Env,
  incidentId: string,
  field: IncidentField,
  to: string,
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
  to: string,
): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE incidents SET ${field} = ? WHERE id = ? AND status != 'resolved' AND ${field} IS ?`,
  )
    .bind(to, incidentId, from)
    .run();
  return res.meta?.changes === 1;
}

/**
 * Append a system line (an event, not a person's update) to the incident
 * timeline at the given status. Marked kind = 'event' (#602).
 */
export async function recordTimelineEntry(
  env: Env,
  incidentId: string,
  body: string,
  status: IncidentStatus,
): Promise<void> {
  await new D1Db(env.DB).run(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES (?, ?, ?, ?, ?, 'event')",
    [`iu_${crypto.randomUUID()}`, incidentId, body, status, new Date().toISOString()],
  );
}

/**
 * Record that something happened (#602): a lead taken, an escalation, an
 * automatic page. Timeline only, no channel message, at the incident's current
 * status. Best-effort: never throws, so the action itself is never lost.
 */
export async function recordTimelineEvent(env: Env, incidentId: string, body: string): Promise<void> {
  try {
    const inc = await new D1Db(env.DB).get<{ status: IncidentStatus }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
    if (inc) await recordTimelineEntry(env, incidentId, body, inc.status);
  } catch {
    /* the action stands without its timeline line */
  }
}

/** Rows a statement changed (0 when the driver reports nothing). */
async function changes(stmt: D1PreparedStatement): Promise<number> {
  const res = await stmt.run();
  return res.meta?.changes ?? 0;
}

// --- Severity and route -----------------------------------------------------

/**
 * Write severity `to` only if the incident is open and its severity is still
 * `from`. False when another writer got there first (or it was resolved). A
 * claimed force close counts as closed, though its status only turns resolved a
 * moment later (#630).
 */
export async function swapSeverity(
  env: Env,
  incidentId: string,
  from: IncidentSeverity | null,
  to: IncidentSeverity,
): Promise<boolean> {
  const stmt = env.DB.prepare(
    "UPDATE incidents SET severity = ? WHERE id = ? AND status != 'resolved' AND force_closed_at IS NULL AND severity IS ?",
  ).bind(to, incidentId, from);
  return (await changes(stmt)) === 1;
}

/**
 * Write route `to` only if the incident is open and its route is still `from`.
 * False when another writer got there first (or it was resolved).
 */
export async function swapRoutingPath(
  env: Env,
  incidentId: string,
  from: RoutingPath,
  to: RoutingPath,
): Promise<boolean> {
  const stmt = env.DB.prepare(
    "UPDATE incidents SET routing_path = ? WHERE id = ? AND routing_path = ? AND status != 'resolved'",
  ).bind(to, incidentId, from);
  return (await changes(stmt)) > 0;
}

// --- Declare-time fields ----------------------------------------------------

/**
 * Store a list column (regions, components) on an incident that was just
 * declared, before anyone else can see it. Later changes go through
 * `changeIncidentField`, which is guarded.
 */
export async function setDeclaredField(env: Env, incidentId: string, field: IncidentField, value: string): Promise<void> {
  await env.DB.prepare(`UPDATE incidents SET ${field} = ? WHERE id = ?`).bind(value, incidentId).run();
}

// --- Drills -----------------------------------------------------------------

/** Flag an incident as a drill. Idempotent. */
export async function markIncidentDrill(env: Env, incidentId: string): Promise<void> {
  await env.DB.prepare("UPDATE incidents SET is_drill = 1 WHERE id = ?").bind(incidentId).run();
}

/**
 * Mark an open incident force closed (#557): who, why, when. Of two force
 * closes (or one and a resolve) racing, only the first gets 1 back. `severity`
 * is the one the caller checked: if it changed since, nothing is claimed, so an
 * incident just raised to SEV1 isn't closed as an accident (#630). With
 * `duplicateOf`, one of those incidents must still not be force closed, so two
 * people can't close a pair as duplicates of each other (#576).
 */
export async function claimForceClose(
  env: Env,
  incidentId: string,
  f: { at: string; by: string; reason: string; note: string | null; severity: IncidentSeverity | null; duplicateOf: string[] | null },
): Promise<number> {
  const duplicateOf = f.duplicateOf ? JSON.stringify(f.duplicateOf) : null;
  return changes(
    env.DB.prepare(
      "UPDATE incidents SET force_closed_at = ?, force_closed_by = ?, force_close_reason = ?, force_close_note = ? " +
        "WHERE id = ? AND status != 'resolved' AND force_closed_at IS NULL AND severity IS ? " +
        "AND (? IS NULL OR EXISTS (SELECT 1 FROM incidents t WHERE t.id IN (SELECT value FROM json_each(?)) AND t.force_closed_at IS NULL))",
    ).bind(f.at, f.by, f.reason, f.note, incidentId, f.severity, duplicateOf, duplicateOf),
  );
}

/** Keep a drill until `until`. Returns rows changed (0 for a real incident). */
export async function keepDrillUntil(env: Env, incidentId: string, until: string): Promise<number> {
  return changes(env.DB.prepare("UPDATE incidents SET keep_until = ? WHERE id = ? AND is_drill = 1").bind(until, incidentId));
}

/**
 * The statement that deletes a drill's incident row, for the purge batch (one
 * transaction with its child rows). Scoped to drills: never deletes a real incident.
 */
export function deleteDrillStatement(env: Env, incidentId: string): D1PreparedStatement {
  return env.DB.prepare("DELETE FROM incidents WHERE id = ? AND is_drill = 1").bind(incidentId);
}

// --- Card mirrors -----------------------------------------------------------

/** The latest human update shown on the pinned card (#224). */
/**
 * Mark an update as an automatic summary (#616): it still posts and shows, but
 * isn't an update from a person, so it neither resets the "no update" reminder
 * nor counts as acknowledging the incident.
 */
export async function markAutoSummary(env: Env, updateId: string): Promise<void> {
  await new D1Db(env.DB).run("UPDATE incident_updates SET kind = 'summary' WHERE id = ?", [updateId]);
}

/** Archive (a time and actor) or unarchive (null) an incident (#624). */
export async function setArchived(env: Env, incidentId: string, at: string | null, by: string | null): Promise<void> {
  // Unarchiving stamps unarchived_at, so automatic archiving waits 7 days from it (#626).
  await new D1Db(env.DB).run(
    "UPDATE incidents SET archived_at = ?, archived_by = ?, unarchived_at = CASE WHEN ? IS NULL THEN ? ELSE unarchived_at END WHERE id = ?",
    [at, at ? by : null, at, new Date().toISOString(), incidentId],
  );
}

/** Set or clear when the problem really began (#606). created_at is never touched. */
export async function setStartedAt(env: Env, incidentId: string, startedAt: string | null, by: string | null): Promise<void> {
  await new D1Db(env.DB).run("UPDATE incidents SET started_at = ?, started_at_by = ? WHERE id = ?", [startedAt, startedAt ? by : null, incidentId]);
}

export async function setLatestUpdate(
  env: Env,
  incidentId: string,
  text: string,
  by: string | null,
  at: string = new Date().toISOString(),
): Promise<void> {
  await env.DB.prepare(
    "UPDATE incidents SET latest_update = ?, latest_update_by = ?, latest_update_at = ? WHERE id = ?",
  )
    .bind(text, by, at, incidentId)
    .run();
}

/** The AI summary mirrored on the pinned card. */
export async function setCurrentSummary(
  env: Env,
  incidentId: string,
  text: string,
  at: string = new Date().toISOString(),
): Promise<void> {
  await env.DB.prepare("UPDATE incidents SET current_summary = ?, current_summary_at = ? WHERE id = ?")
    .bind(text, at, incidentId)
    .run();
}

// --- Stakeholder reminders --------------------------------------------------

/** Count another reminder, sent at `at`. */
export async function recordReminder(env: Env, incidentId: string, at: string, count: number): Promise<void> {
  await env.DB.prepare("UPDATE incidents SET last_reminded_at = ?, reminder_count = ? WHERE id = ?")
    .bind(at, count, incidentId)
    .run();
}

/** An update since the last reminder starts a fresh spell. */
export async function resetReminderCount(env: Env, incidentId: string): Promise<void> {
  await env.DB.prepare("UPDATE incidents SET reminder_count = 0 WHERE id = ?").bind(incidentId).run();
}

// --- Monitoring soak (#280, #333, #357) -------------------------------------

/** Start (or restart) a soak: check back at `until`. */
export async function startSoak(env: Env, incidentId: string, until: string): Promise<void> {
  await env.DB.prepare("UPDATE incidents SET monitoring_until = ?, soak_prompted_at = NULL WHERE id = ?")
    .bind(until, incidentId)
    .run();
}

/** End a running soak, if there is one. */
export async function endSoak(env: Env, incidentId: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE incidents SET monitoring_until = NULL, soak_prompted_at = NULL WHERE id = ? AND monitoring_until IS NOT NULL",
  )
    .bind(incidentId)
    .run();
}

/**
 * Claim the soak-ended prompt (and count it as a reminder) so two overlapping
 * sweeps post it once. Only while still at Monitoring with the same check-back
 * time and no prompt yet. True when this caller won the claim.
 */
export async function claimSoakPrompt(env: Env, incidentId: string, at: string, monitoringUntil: string): Promise<boolean> {
  const stmt = env.DB.prepare(
    "UPDATE incidents SET soak_prompted_at = ?, last_reminded_at = ?, reminder_count = 0 WHERE id = ? AND soak_prompted_at IS NULL AND monitoring_until = ? AND status = 'monitoring'",
  ).bind(at, at, incidentId, monitoringUntil);
  return (await changes(stmt)) > 0;
}

/** Remember the posted prompt's ts, for the claim made at `promptedAt`. */
export async function recordSoakPromptTs(env: Env, incidentId: string, ts: string, promptedAt: string): Promise<void> {
  await env.DB.prepare("UPDATE incidents SET soak_prompt_ts = ? WHERE id = ? AND soak_prompted_at = ?")
    .bind(ts, incidentId, promptedAt)
    .run();
}

/** The prompt was not delivered: release the claim made at `promptedAt`. */
export async function releaseSoakPrompt(env: Env, incidentId: string, promptedAt: string): Promise<void> {
  await env.DB.prepare("UPDATE incidents SET soak_prompted_at = NULL WHERE id = ? AND soak_prompted_at = ?")
    .bind(incidentId, promptedAt)
    .run();
}

/** Clear the stored prompt ts if it is still `ts`. True for the one caller that cleared it. */
export async function takeSoakPromptTs(env: Env, incidentId: string, ts: string): Promise<boolean> {
  const stmt = env.DB.prepare("UPDATE incidents SET soak_prompt_ts = NULL WHERE id = ? AND soak_prompt_ts = ?").bind(
    incidentId,
    ts,
  );
  return (await changes(stmt)) > 0;
}

/**
 * Extend an ended, prompted soak to `until`, only while still at Monitoring
 * and still prompted at `promptedAt` (so of several clicks only the first
 * lands). Clears the prompt ts: the Extend click rewrites its own prompt.
 */
export async function extendPromptedSoak(
  env: Env,
  incidentId: string,
  until: string,
  promptedAt: string,
): Promise<boolean> {
  const stmt = env.DB.prepare(
    "UPDATE incidents SET monitoring_until = ?, soak_prompted_at = NULL, soak_prompt_ts = NULL WHERE id = ? AND status = 'monitoring' AND soak_prompted_at = ?",
  ).bind(until, incidentId, promptedAt);
  return (await changes(stmt)) > 0;
}
