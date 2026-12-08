/// <reference types="@cloudflare/workers-types" />
// Change an open incident's route after declare (#202): e.g. a minor issue
// declared from Slack (internal by default) that turns out to need no
// Engineering becomes Support only, or back again if Engineering is needed.
// Same shape as severity.ts: guarded write via the incident store, timeline entry, dashboard refresh and a
// channel notice.

import type { Env } from "../env";
import { ROUTING_PATH_LABEL, type RoutingPath } from "../status/types";
import { changeIncidentField } from "./store";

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
  // Compare-and-swap in the incident store, so two people switching at once
  // don't both announce. A stored NULL reads as internal (the default route).
  const change = await changeIncidentField(
    env,
    incidentId,
    "routing_path",
    to,
    () => `Route set to ${ROUTING_PATH_LABEL[to]}.`,
    (before) => (before ?? "internal") === to,
  );
  if (change.outcome !== "changed") return change.outcome;
  const from = (change.before ?? "internal") as RoutingPath;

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
