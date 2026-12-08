/// <reference types="@cloudflare/workers-types" />
// Every HTTP route, in match order. Groups never overlap on a path, so their
// order here does not matter; inside a group, order does (see router.ts).

import type { Route } from "../router";
import { authRoutes } from "./auth";
import { webhookRoutes } from "./webhooks";
import { incidentRoutes } from "./incidents";
import { oncallRoutes } from "./oncall";
import { teamRoutes } from "./teams";
import { agentRoutes } from "./agents";
import { maintenanceRoutes } from "./maintenance";
import { reportingRoutes } from "./reporting";
import { postmortemRoutes } from "./postmortem";
import { delegatedRoutes } from "./delegated";

export const routes: Route[] = [
  ...authRoutes,
  ...webhookRoutes,
  ...incidentRoutes,
  ...oncallRoutes,
  ...teamRoutes,
  ...agentRoutes,
  ...maintenanceRoutes,
  ...reportingRoutes,
  ...postmortemRoutes,
  ...delegatedRoutes,
];
