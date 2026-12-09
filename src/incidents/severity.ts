/// <reference types="@cloudflare/workers-types" />
// Incident severity: set/change the fixed-scale severity on an incident and
// record the change as a timeline update. Kept as a small direct-D1 service
// rather than a StatusSink method — severity isn't mirrored to Statuspage, so it
// doesn't belong in the sink fan-out. See ROADMAP.md.

import type { Env } from "../env";
import { agentLabel, agentPlainLabel } from "../slack/escape";
import { D1Db } from "../status/d1";
import { changeIncidentField, recordTimelineEntry, swapIncidentField } from "./store";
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
  return swapIncidentField(env, incidentId, "severity", from, to);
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
  // Compare-and-swap in the incident store: two people changing it at once
  // can't both announce "from X" while one silently overwrites the other.
  const change = await changeIncidentField(
    env,
    incidentId,
    "severity",
    severity,
    () => `Severity set to ${SEVERITY_LABEL[severity]}${opts.agent ? ` by ${agentPlainLabel(opts.agent)}` : ""}.`,
  );
  if (change.outcome !== "changed") return change.outcome;
  const before = change.before as IncidentSeverity | null;
  const status = change.status as IncidentStatus;
  const routed = await db.get<{ routing_path: RoutingPath | null }>("SELECT routing_path FROM incidents WHERE id = ?", [incidentId]);

  // Back to SEV3 on a partner/minor incident that was a Full response only
  // because of its severity (#366): don't switch back on its own while an
  // Engineering Lead is engaged. Keep it Full (route internal); the board
  // offers "Switch to Support-led".
  let keptFull = false;
  const path = routed?.routing_path ?? "internal";
  if (path !== "internal" && needsFullResponse(before) && !needsFullResponse(severity)) {
    const el = await db.get<{ slack_user_id: string }>(
      "SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'engineering_lead'",
      [incidentId],
    );
    if (el) {
      // A guarded swap in the incident store: lands only if the route is still
      // `path` and the incident is still open.
      keptFull = await swapIncidentField(env, incidentId, "routing_path", path, "internal");
      if (keptFull) {
        await recordTimelineEntry(env, incidentId, "Response kept at Full response: the Engineering Lead is engaged.", status);
      }
    }
  }

  // Refresh the pinned dashboard so the card shows the new severity in place,
  // and say so in the channel: the pinned card alone is easy to miss.
  try {
    const { refreshDashboard, announceInChannel } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
    const from = before ? ` from ${SEVERITY_LABEL[before]}` : "";
    const user = actor?.replace(/^web:/, "");
    const by = opts.agent
      ? ` by ${agentLabel(opts.agent)}`
      : user && /^[UW][A-Z0-9]{6,}$/.test(user) ? ` by <@${user}>` : "";
    const extra = keptFull ? keptFullNotice() : responseChangeNotice(path, before, severity);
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
