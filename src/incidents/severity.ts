/// <reference types="@cloudflare/workers-types" />
// Incident severity: set/change the fixed-scale severity on an incident and
// record the change as a timeline update. Kept as a small direct-D1 service
// rather than a StatusSink method — severity isn't mirrored to Statuspage, so it
// doesn't belong in the sink fan-out. See ROADMAP.md.

import type { Env } from "../env";
import { agentLabel, agentPlainLabel } from "../slack/escape";
import { changeIncidentField, swapIncidentField } from "./store";
import { SEVERITY_LABEL, type IncidentSeverity } from "../status/types";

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
    await announceInChannel(env, incidentId, `:rotating_light: Severity changed${from} to *${SEVERITY_LABEL[severity]}*${by}.`);
  } catch {
    /* non-fatal */
  }
  return "changed";
}
