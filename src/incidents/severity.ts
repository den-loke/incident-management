/// <reference types="@cloudflare/workers-types" />
// Incident severity: set/change the fixed-scale severity on an incident and
// record the change as a timeline update. Kept as a small direct-D1 service
// rather than a StatusSink method — severity isn't mirrored to Statuspage, so it
// doesn't belong in the sink fan-out. See ROADMAP.md.

import type { Env } from "../env";
import { agentLabel, agentPlainLabel } from "../slack/escape";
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
 * Write `to` only if the incident is open and its severity is still `from`.
 * Returns false when another writer got there first (or it was resolved).
 * Exported for tests.
 */
export async function swapSeverity(
  env: Env,
  incidentId: string,
  from: IncidentSeverity | null,
  to: IncidentSeverity,
): Promise<boolean> {
  const r = await env.DB.prepare(
    "UPDATE incidents SET severity = ? WHERE id = ? AND status != 'resolved' AND severity IS ?",
  )
    .bind(to, incidentId, from)
    .run();
  return r.meta.changes === 1;
}

/** changed/unchanged: applied (or already that). resolved/not_found: refused. */
export type SeverityOutcome = "changed" | "unchanged" | "resolved" | "not_found";

export async function setSeverity(
  env: Env,
  incidentId: string,
  severity: IncidentSeverity,
  /** Slack user id (or `web:<id>`) of whoever changed it, named in the channel notice. */
  actor?: string,
  /** `agent`: name of the MCP agent that changed it, named in the notice and the timeline (#304). */
  opts: { agent?: string } = {},
): Promise<SeverityOutcome> {
  const db = new D1Db(env.DB);
  // Compare-and-swap: the write only lands if severity is still what we read,
  // so two people changing it at once can't both announce "from X" while one
  // silently overwrites the other. On a lost race, re-read and try again.
  let inc: { status: IncidentStatus; severity: IncidentSeverity | null } | null = null;
  for (let attempt = 0; ; attempt++) {
    inc = await db.get<{ status: IncidentStatus; severity: IncidentSeverity | null }>(
      "SELECT status, severity FROM incidents WHERE id = ?",
      [incidentId],
    );
    if (!inc) return "not_found";
    // A resolved incident's severity is part of its record; don't rewrite it.
    if (inc.status === "resolved") return "resolved";
    // Same severity again: nothing changes, so no timeline entry or notice.
    if (inc.severity === severity) return "unchanged";
    if (await swapSeverity(env, incidentId, inc.severity, severity)) break;
    if (attempt >= 4) return "unchanged";
  }

  // Record the change on the timeline at the incident's current status.
  await db.run(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
    [
      uid("iu"),
      incidentId,
      `Severity set to ${SEVERITY_LABEL[severity]}${opts.agent ? ` by ${agentPlainLabel(opts.agent)}` : ""}.`,
      inc.status,
      nowIso(),
    ],
  );

  // Refresh the pinned dashboard so the card shows the new severity in place,
  // and say so in the channel: the pinned card alone is easy to miss.
  try {
    const { refreshDashboard, announceInChannel } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
    const from = inc.severity ? ` from ${SEVERITY_LABEL[inc.severity]}` : "";
    const user = actor?.replace(/^web:/, "");
    const by = opts.agent
      ? ` by ${agentLabel(opts.agent)}`
      : user && /^[UW][A-Z0-9]{6,}$/.test(user) ? ` by <@${user}>` : "";
    await announceInChannel(env, incidentId, `:rotating_light: Severity changed${from} to *${SEVERITY_LABEL[severity]}*${by}.`);
  } catch {
    /* non-fatal */
  }
  return "changed";
}
