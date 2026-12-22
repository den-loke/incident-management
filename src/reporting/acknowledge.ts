/// <reference types="@cloudflare/workers-types" />
// Time to acknowledge (MTTA input) for one incident, shared by the report
// (`/api/reports`, CSV) and Insights so both headline numbers agree (#521).
//
// identified_at is stamped the first time status reaches 'identified' or
// beyond, so an incident resolved straight from 'investigating' gets
// identified_at == resolved_at. That is not an acknowledgement: counting it
// made MTTA repeat MTTR. For those rows (and older rows with no identified_at)
// use the first update after the opening one, which is when someone first
// responded. No stored data is rewritten.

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

/** Seconds from declare to first acknowledgement, or null if there is none yet. */
export async function acknowledgeSeconds(db: Db, row: AckRow): Promise<number | null> {
  if (row.identified_at && !identifiedOnlyByResolve(row)) {
    const s = secondsBetween(row.created_at, row.identified_at);
    return s >= 0 ? s : null;
  }
  // updates[0] is the opening update (same instant as created); the next one
  // is the first human/engine acknowledgement.
  const next = await db.get<{ created_at: string }>(
    "SELECT created_at FROM incident_updates WHERE incident_id = ? ORDER BY created_at LIMIT 1 OFFSET 1",
    [row.id],
  );
  if (!next) return null;
  const s = secondsBetween(row.created_at, next.created_at);
  return s >= 0 ? s : null;
}
