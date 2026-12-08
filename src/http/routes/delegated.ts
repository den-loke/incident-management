/// <reference types="@cloudflare/workers-types" />
// Route families that own their own sub-routing (and decline with null).

import { open, type Route } from "../router";
import { handlePracticeRequest } from "../../practice/api";
import { handleFeatureRequestRoute } from "../../requests/api";

export const delegatedRoutes: Route[] = [
  // --- Feature request board (#164), session-gated. See src/requests/api.ts. ---
  open("*", /^\/api\/feature-requests/, async ({ request, env, ctx, url }) => {
    const fr = await handleFeatureRequestRoute(request, env, url, ctx);
    if (fr) return fr;
    return null;
  }),

  // --- Practice API: agent-driven practice incidents, TEST deployment only.
  // Fails closed (404) unless DEPLOYMENT_ENV=test and PRACTICE_API_TOKEN set. ---
  open("*", /^\/api\/practice\//, async ({ request, env, url }) => {
    const practice = await handlePracticeRequest(request, env, url);
    if (practice) return practice;
    return null;
  }),
];
