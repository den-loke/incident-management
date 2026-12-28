/// <reference types="@cloudflare/workers-types" />
// Change an open incident's route (its response, #366) after declare (#202): e.g. a minor issue
// declared from Slack (internal by default) that turns out to need no
// Engineering becomes Support only, or back again if Engineering is needed.
// Same shape as severity.ts: D1 write, timeline entry, dashboard refresh and a
// channel notice.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { swapRoutingPath } from "./store";
import { rolesFor } from "../roles/service";
import {
  RESPONSE_LABEL,
  RESPONSE_MEANING,
  ROUTING_PATHS,
  needsFullResponse,
  responseFor,
  responseLabel,
  type IncidentSeverity,
  type IncidentStatus,
  type RoutingPath,
} from "../status/types";

/** `full_required`: a Support-led route was chosen at SEV1/SEV2 (#366). */
export type RouteOutcome = "changed" | "unchanged" | "resolved" | "not_found" | "full_required";

/**
 * Parse a route as people type it (#366): the stored ids plus the response
 * names (`full`, `support-led`) and the reasons (`partner`, `minor`).
 * `support-led` alone means the Minor reason.
 */
export function parseRoute(raw: string): RoutingPath | null {
  const v = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if ((ROUTING_PATHS as readonly string[]).includes(v)) return v as RoutingPath;
  if (v === "full" || v === "full-response") return "internal";
  if (v === "partner" || v === "partner-outage") return "external";
  if (v === "minor" || v === "support-led") return "support";
  return null;
}

/** Dashboard button that switches the route; the value is the target route. */
export const ROUTE_ACTION_PREFIX = "inc_route:";

/** What a route means at a severity, led by the response, for channel notices (#366). */
export function routeMeaning(to: RoutingPath, severity: IncidentSeverity | null = null): string {
  const response = responseFor(to, severity);
  return `${RESPONSE_LABEL[response]}: ${RESPONSE_MEANING[response]}`;
}

export async function setRoutingPath(
  env: Env,
  incidentId: string,
  to: RoutingPath,
  /** Slack user id (or `web:<id>`) of whoever changed it. */
  actor?: string,
): Promise<RouteOutcome> {
  const db = new D1Db(env.DB);
  const inc = await db.get<{ status: IncidentStatus; routing_path: RoutingPath | null; severity: IncidentSeverity | null }>(
    "SELECT status, routing_path, severity FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return "not_found";
  if (inc.status === "resolved") return "resolved";
  // SEV1/SEV2 always get a Full response (#366), so a Support-led route is refused.
  if (to !== "internal" && needsFullResponse(inc.severity)) return "full_required";
  const from = inc.routing_path ?? "internal";
  if (from === to) return "unchanged";
  // Compare-and-swap so two people switching at once don't both announce.
  if (!(await swapRoutingPath(env, incidentId, from, to))) return "unchanged";

  await db.run(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES (?, ?, ?, ?, ?, 'event')",
    [`iu_${crypto.randomUUID()}`, incidentId, `Response set to ${responseLabel(to, inc.severity)}.`, inc.status, new Date().toISOString()],
  );

  // A route with no Engineering Lead releases the one on record (#715): otherwise a later raise
  // to SEV1/SEV2 still counts the released person as lead and Engineering on-call is never paged.
  if (!rolesFor(to, inc.severity).includes("engineering_lead")) {
    const lead = await db.get<{ slack_user_id: string }>(
      "SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'engineering_lead'",
      [incidentId],
    );
    if (lead) {
      await db.run("DELETE FROM incident_roles WHERE incident_id = ? AND role = 'engineering_lead'", [incidentId]);
      await db.run(
        "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES (?, ?, ?, ?, ?, 'event')",
        [`iu_${crypto.randomUUID()}`, incidentId, `Engineering Lead released: <@${lead.slack_user_id}>.`, inc.status, new Date().toISOString()],
      );
    }
  }

  try {
    const { refreshDashboard, announceInChannel } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
    const user = actor?.replace(/^web:/, "");
    const by = user && /^[UW][A-Z0-9]{6,}$/.test(user) ? ` by <@${user}>` : "";
    await announceInChannel(
      env,
      incidentId,
      `:twisted_rightwards_arrows: Response changed from ${responseLabel(from, inc.severity)} to *${responseLabel(to, inc.severity)}*${by}. ${routeMeaning(to, inc.severity)}`,
    );
  } catch {
    /* non-fatal */
  }
  return "changed";
}
