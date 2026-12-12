/// <reference types="@cloudflare/workers-types" />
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
import type { IncidentStatus } from "../status/types";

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
