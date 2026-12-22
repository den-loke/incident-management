/// <reference types="@cloudflare/workers-types" />
// Route families that own their own matching and auth. Each returns null for a
// request it does not serve, so it falls through like any unmatched path.
import { handlePracticeRequest } from "../../practice/api";
import { handleFeatureRequestRoute } from "../../requests/api";
import { open, type Route } from "../router";

export const delegatedRoutes: Route[] = [
  // --- Feature request board (#164), session-gated inside. See src/requests/api.ts. ---
  open("*", /^\/api\/feature-requests/, ({ request, env, url, ctx }) => handleFeatureRequestRoute(request, env, url, ctx)),

  // --- Practice API: agent-driven practice incidents, TEST deployment only.
  // Fails closed (404) unless DEPLOYMENT_ENV=test and PRACTICE_API_TOKEN set. ---
  open("*", /^\/api\/practice\//, ({ request, env, url }) => handlePracticeRequest(request, env, url)),
];
