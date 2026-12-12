/// <reference types="@cloudflare/workers-types" />
// Every HTTP route, in match order (#421). Groups never overlap on a path, so
// their order here does not matter; inside a group, order does (see router.ts).

import type { Route } from "../router";
import { slackRoutes } from "./slack";
import { authRoutes } from "./auth";
import { webhookRoutes } from "./webhooks";
import { incidentRoutes } from "./incidents";
import { oncallRoutes } from "./oncall";
import { teamRoutes } from "./teams";
import { delegatedRoutes } from "./delegated";
import { mcpRoutes } from "./mcp";
import { maintenanceRoutes } from "./maintenance";
import { reportingRoutes } from "./reporting";
import { postmortemRoutes } from "./postmortem";

export const routes: Route[] = [
  ...slackRoutes,
  ...authRoutes,
  ...webhookRoutes,
  ...incidentRoutes,
  ...oncallRoutes,
  ...teamRoutes,
  ...delegatedRoutes,
  ...mcpRoutes,
  ...maintenanceRoutes,
  ...reportingRoutes,
  ...postmortemRoutes,
];
