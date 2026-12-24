// Numeric incident durations derived from lifecycle timestamps (migration 0015).
// Server-side counterpart to the web's deriveDurations (which formats strings);
// the MCP surface returns raw seconds so agents can compute/compare freely.

import type { Incident } from "../status/types";

function secondsBetween(from: string, to: string): number | null {
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 1000) : null;
}

export interface DurationsSeconds {
  /** created_at → (resolved_at | now). */
  total_seconds: number | null;
  /** created_at → identified_at (time to detect/acknowledge). */
  time_to_identify_seconds: number | null;
  /** created_at → resolved_at (time to fix). */
  time_to_resolve_seconds: number | null;
  /** started_at → created_at (time to detect); null unless started_at is set (#606). */
  time_to_detect_seconds: number | null;
  /** started_at → (resolved_at | now); null unless started_at is set (#606). */
  total_from_start_seconds: number | null;
}

/**
 * identified_at when it marks a real move to identified, else null.
 * identified_at is stamped on the first move to identified *or beyond*, so an
 * incident resolved straight from investigating gets identified_at ==
 * resolved_at. That is not an identification (same rule as #521 for MTTA).
 */
export function realIdentifiedAt(
  incident: Pick<Incident, "identified_at" | "resolved_at">,
): string | null {
  const { identified_at, resolved_at } = incident;
  if (!identified_at) return null;
  if (resolved_at && new Date(identified_at).getTime() === new Date(resolved_at).getTime()) {
    return null;
  }
  return identified_at;
}

export function deriveDurationsSeconds(incident: Incident): DurationsSeconds {
  const end = incident.resolved_at ?? new Date().toISOString();
  const identifiedAt = realIdentifiedAt(incident);
  return {
    total_seconds: secondsBetween(incident.created_at, end),
    time_to_identify_seconds: identifiedAt
      ? secondsBetween(incident.created_at, identifiedAt)
      : null,
    time_to_resolve_seconds: incident.resolved_at
      ? secondsBetween(incident.created_at, incident.resolved_at)
      : null,
    time_to_detect_seconds: incident.started_at ? secondsBetween(incident.started_at, incident.created_at) : null,
    total_from_start_seconds: incident.started_at ? secondsBetween(incident.started_at, end) : null,
  };
}
