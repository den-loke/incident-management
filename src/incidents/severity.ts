/// <reference types="@cloudflare/workers-types" />
// Incident severity: set/change the fixed-scale severity on an incident and
// record the change as a timeline update. Kept as a small direct-D1 service
// rather than a StatusSink method — severity isn't mirrored to Statuspage, so it
// doesn't belong in the sink fan-out. See ROADMAP.md.

import type { Env } from "../env";
import { changeByLabel, changeByPlainLabel, type ChangeBy } from "../slack/escape";
import { D1Db } from "../status/d1";
import {
  RESPONSE_LABEL,
  RESPONSE_MEANING,
  SEVERITY_LABEL,
  needsFullResponse,
  responseFor,
  responseLabel,
  type IncidentSeverity,
  type IncidentStatus,
  type RoutingPath,
} from "../status/types";

/**
 * The extra channel line when a severity change changes the response (#366).
 * Raised to SEV1/SEV2 on a Support-led incident: it becomes a Full response and
 * needs an Engineering Lead. Dropped back to SEV3 with nobody holding
 * Engineering Lead: back to Support-led (with an Engineering Lead engaged,
 * setSeverity keeps it Full instead; see keptFullNotice). Exported for tests.
 */
export function responseChangeNotice(
  path: RoutingPath | null,
  from: IncidentSeverity | null,
  to: IncidentSeverity,
): string | null {
  const before = responseFor(path, from);
  const after = responseFor(path, to);
  if (before === after) return null;
  const sev = SEVERITY_LABEL[to].split(" ")[0];
  if (after === "full") {
    return `:busts_in_silhouette: Now *${responseLabel(path, to)}*. ${sev} needs an Engineering Lead, even for a ${
      path === "external" ? "partner outage" : "minor incident"
    }: we may need workarounds. Engineering, please take Engineering Lead.`;
  }
  // Nobody took Engineering Lead, so nobody is disengaged by going back.
  return `:busts_in_silhouette: Back to *${responseLabel(path, to)}*: ${RESPONSE_MEANING.support_led}`;
}

/** The line when SEV3 keeps a Full response because Engineering is engaged (#366). */
export function keptFullNotice(): string {
  return `:busts_in_silhouette: Staying *${RESPONSE_LABEL.full}*: the Engineering Lead is already engaged. Choose *Switch to ${RESPONSE_LABEL.support_led}* on the board if Engineering is no longer needed.`;
}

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
  opts: { agent?: ChangeBy } = {},
): Promise<SeverityOutcome> {
  const db = new D1Db(env.DB);
  // Compare-and-swap: the write only lands if severity is still what we read,
  // so two people changing it at once can't both announce "from X" while one
  // silently overwrites the other. On a lost race, re-read and try again.
  type Row = { status: IncidentStatus; severity: IncidentSeverity | null; routing_path: RoutingPath | null };
  let inc: Row | null = null;
  for (let attempt = 0; ; attempt++) {
    inc = await db.get<Row>(
      "SELECT status, severity, routing_path FROM incidents WHERE id = ?",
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
      `Severity set to ${SEVERITY_LABEL[severity]}${opts.agent ? ` by ${changeByPlainLabel(opts.agent)}` : ""}.`,
      inc.status,
      nowIso(),
    ],
  );

  // Back to SEV3 on a partner/minor incident that was a Full response only
  // because of its severity (#366): don't switch back on its own while an
  // Engineering Lead is engaged. Keep it Full (route internal); the board
  // offers "Switch to Support-led".
  let keptFull = false;
  const path = inc.routing_path ?? "internal";
  if (path !== "internal" && needsFullResponse(inc.severity) && !needsFullResponse(severity)) {
    const el = await db.get<{ slack_user_id: string }>(
      "SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'engineering_lead'",
      [incidentId],
    );
    if (el) {
      const r = await env.DB.prepare(
        "UPDATE incidents SET routing_path = 'internal' WHERE id = ? AND routing_path = ? AND status != 'resolved'",
      )
        .bind(incidentId, path)
        .run();
      keptFull = r.meta.changes === 1;
      if (keptFull) {
        await db.run(
          "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
          [uid("iu"), incidentId, "Response kept at Full response: the Engineering Lead is engaged.", inc.status, nowIso()],
        );
      }
    }
  }

  // Refresh the pinned dashboard so the card shows the new severity in place,
  // and say so in the channel: the pinned card alone is easy to miss.
  try {
    const { refreshDashboard, announceInChannel } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
    const from = inc.severity ? ` from ${SEVERITY_LABEL[inc.severity]}` : "";
    const user = actor?.replace(/^web:/, "");
    const by = opts.agent
      ? ` by ${changeByLabel(opts.agent)}`
      : user && /^[UW][A-Z0-9]{6,}$/.test(user) ? ` by <@${user}>` : "";
    const extra = keptFull ? keptFullNotice() : responseChangeNotice(path, inc.severity, severity);
    await announceInChannel(
      env,
      incidentId,
      `:rotating_light: Severity changed${from} to *${SEVERITY_LABEL[severity]}*${by}.${extra ? `\n${extra}` : ""}`,
    );
  } catch {
    /* non-fatal */
  }
  return "changed";
}
