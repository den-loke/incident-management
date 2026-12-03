/// <reference types="@cloudflare/workers-types" />
// Change an open incident's route after declare (#202): e.g. a minor issue
// declared from Slack (internal by default) that turns out to need no
// Engineering becomes Support only, or back again if Engineering is needed.
// Same shape as severity.ts: D1 write, timeline entry, dashboard refresh and a
// channel notice.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { ROUTING_PATH_LABEL, type IncidentStatus, type RoutingPath } from "../status/types";

export type RouteOutcome = "changed" | "unchanged" | "resolved" | "not_found";

/** Dashboard button that switches the route; the value is the target route. */
export const ROUTE_ACTION_PREFIX = "inc_route:";

/** What switching to `to` means for the people involved, for the channel notice. */
function routeMeaning(to: RoutingPath): string {
  if (to === "support") return "Customer Support Lead only, no Engineering Lead, nobody paged.";
  if (to === "external") return "Upstream or partner issue: Customer Support Lead only.";
  return "Full response: Engineering Lead and Customer Support Lead.";
}

export async function setRoutingPath(
  env: Env,
  incidentId: string,
  to: RoutingPath,
  /** Slack user id (or `web:<id>`) of whoever changed it. */
  actor?: string,
): Promise<RouteOutcome> {
  const db = new D1Db(env.DB);
  const inc = await db.get<{ status: IncidentStatus; routing_path: RoutingPath | null }>(
    "SELECT status, routing_path FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return "not_found";
  if (inc.status === "resolved") return "resolved";
  const from = inc.routing_path ?? "internal";
  if (from === to) return "unchanged";
  // Compare-and-swap so two people switching at once don't both announce.
  const res = await env.DB.prepare(
    "UPDATE incidents SET routing_path = ? WHERE id = ? AND routing_path = ? AND status != 'resolved'",
  )
    .bind(to, incidentId, from)
    .run();
  if (!res.meta.changes) return "unchanged";

  await db.run(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
    [`iu_${crypto.randomUUID()}`, incidentId, `Route set to ${ROUTING_PATH_LABEL[to]}.`, inc.status, new Date().toISOString()],
  );

  try {
    const { refreshDashboard, announceInChannel } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
    const user = actor?.replace(/^web:/, "");
    const by = user && /^[UW][A-Z0-9]{6,}$/.test(user) ? ` by <@${user}>` : "";
    await announceInChannel(
      env,
      incidentId,
      `:twisted_rightwards_arrows: Route changed from ${ROUTING_PATH_LABEL[from]} to *${ROUTING_PATH_LABEL[to]}*${by}. ${routeMeaning(to)}`,
    );
  } catch {
    /* non-fatal */
  }
  return "changed";
}
