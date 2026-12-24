/// <reference types="@cloudflare/workers-types" />
// Time to acknowledge (MTTA input) for one incident, shared by the report
// (`/api/reports`, CSV) and Insights so both headline numbers agree (#521).
//
// identified_at is stamped the first time status reaches 'identified' or
// beyond, so an incident resolved straight from 'investigating' gets
// identified_at == resolved_at. That is not an acknowledgement: counting it
// made MTTA repeat MTTR. For those rows (and older rows with no identified_at)
// use the first posted update after the declare, which is when someone first
// responded. No stored data is rewritten.
//
// "After the declare" (#604): the first update stamped later than created_at.
// It used to be "the second update", which assumed an opening update at the
// declare instant; declaring without a description stores none, so the first
// real response was skipped and MTTA came out too long (or empty). Only an
// update stamped at the declare instant is skipped now. Lines the app records
// for events (kind = 'event': a lead taken, an escalation, a page, a severity
// change…, #602) and timeline facts (a separate table, #600) never count.

import type { Db } from "../status/sink";

export interface AckRow {
  id: string;
  created_at: string;
  resolved_at: string | null;
  identified_at: string | null;
}

function secondsBetween(a: string, b: string): number {
  return (new Date(b).getTime() - new Date(a).getTime()) / 1000;
}

/** True when identified_at was only stamped by the jump straight to resolved. */
function identifiedOnlyByResolve(row: AckRow): boolean {
  return (
    !!row.identified_at &&
    !!row.resolved_at &&
    new Date(row.identified_at).getTime() === new Date(row.resolved_at).getTime()
  );
}

/**
 * Seconds from declare to the first acknowledgement, or null if there is none
 * yet (#616): whichever came first of
 *   - a real move to identified (identified_at, unless only stamped by the
 *     jump straight to resolved);
 *   - the first update from a person after the declare (kind = 'update':
 *     automatic summaries, app-recorded events and timeline facts never count);
 *   - the first time someone took Engineering Lead (from the claim's audit
 *     row, or the current holder's assigned_at).
 */
export async function acknowledgeSeconds(db: Db, row: AckRow): Promise<number | null> {
  const candidates: string[] = [];
  if (row.identified_at && !identifiedOnlyByResolve(row)) candidates.push(row.identified_at);
  const next = await db.get<{ created_at: string }>(
    "SELECT created_at FROM incident_updates WHERE incident_id = ? AND kind = 'update' AND created_at > ? ORDER BY created_at LIMIT 1",
    [row.id, row.created_at],
  );
  if (next) candidates.push(next.created_at);
  const claim = await db.get<{ at: string | null }>(
    `SELECT MIN(at) AS at FROM (
       SELECT a.at AS at FROM audit_log a
        WHERE a.action = 'incident.role.claim' AND a.target_type = 'incident' AND a.target_id = ?
          AND a.detail LIKE '%"engineering_lead"%'
       UNION ALL
       SELECT r.assigned_at AS at FROM incident_roles r WHERE r.incident_id = ? AND r.role = 'engineering_lead'
     )`,
    [row.id, row.id],
  );
  if (claim?.at) candidates.push(claim.at);
  const valid = candidates.map((c) => secondsBetween(row.created_at, c)).filter((s) => s >= 0);
  return valid.length ? Math.min(...valid) : null;
}
