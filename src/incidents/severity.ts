/// <reference types="@cloudflare/workers-types" />
// Incident severity: set/change the fixed-scale severity on an incident and
// record the change as a timeline update. Kept as a small direct-D1 service
// rather than a StatusSink method — severity isn't mirrored to Statuspage, so it
// doesn't belong in the sink fan-out. See ROADMAP.md.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import {
  SEVERITY_LABEL,
  type IncidentSeverity,
  type IncidentStatus,
} from "../status/types";

function nowIso(): string {
  return new Date().toISOString();
}
function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

/**
 * Set an incident's severity and append a timeline update noting the change.
 * Returns false if the incident does not exist.
 */
/** changed/unchanged: applied (or already that). resolved/not_found: refused. */
export type SeverityOutcome = "changed" | "unchanged" | "resolved" | "not_found";

export async function setSeverity(
  env: Env,
  incidentId: string,
  severity: IncidentSeverity,
  /** Slack user id (or `web:<id>`) of whoever changed it, named in the channel notice. */
  actor?: string,
): Promise<SeverityOutcome> {
  const db = new D1Db(env.DB);
  const inc = await db.get<{ status: IncidentStatus; severity: IncidentSeverity | null }>(
    "SELECT status, severity FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return "not_found";
  // A resolved incident's severity is part of its record; don't rewrite it.
  if (inc.status === "resolved") return "resolved";
  // Same severity again: nothing changes, so no timeline entry or notice.
  if (inc.severity === severity) return "unchanged";

  await db.run("UPDATE incidents SET severity = ? WHERE id = ?", [severity, incidentId]);

  // Record the change on the timeline at the incident's current status.
  await db.run(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
    [uid("iu"), incidentId, `Severity set to ${SEVERITY_LABEL[severity]}.`, inc.status, nowIso()],
  );

  // Refresh the pinned dashboard so the card shows the new severity in place,
  // and say so in the channel: the pinned card alone is easy to miss.
  try {
    const { refreshDashboard, announceInChannel } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
    const from = inc.severity ? ` from ${SEVERITY_LABEL[inc.severity]}` : "";
    const user = actor?.replace(/^web:/, "");
    const by = user && /^[UW][A-Z0-9]{6,}$/.test(user) ? ` by <@${user}>` : "";
    await announceInChannel(env, incidentId, `:rotating_light: Severity changed${from} to *${SEVERITY_LABEL[severity]}*${by}.`);
  } catch {
    /* non-fatal */
  }
  return "changed";
}
