/// <reference types="@cloudflare/workers-types" />
// Worker entry point. HTTP requests go through the route table in src/http
// (one file per feature area, #421); whatever no route takes falls through to
// the legacy redirect, the JSON 404 for /api, then the static SPA. Time-driven
// work runs from the cron triggers.
import { withPracticeOverrides } from "./practice/api";
import { configureSeverityScheme } from "./status/severityScheme";
import { refreshSeverityDefinitions } from "./status/severityDefinitions";
import { refreshRegions } from "./incidents/regions";
import type { Env } from "./env";
import { legacyDashboardRedirect } from "./auth/oidc";
import { runOncallScheduled } from "./oncall/cron";
import { BadRequest } from "./http/validate";
import { json } from "./http/respond";
import { dispatch } from "./http/router";
import { routes } from "./http/routes";

export { Incident } from "./incident";
export { IncidentCounter } from "./counter";

async function handleFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // Test env only: a token-carrying E2E request may run in drills-only mode (#552).
  env = withPracticeOverrides(env, request.headers);
  configureSeverityScheme(env); // labels in the workspace's severity scheme (#381)
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return json({ status: "ok" });
  }

  // The team's severity definitions (#383) for the pickers the routes build
  // (Slack modals, MCP schemas). Cached; reloads at most every 30 s.
  await refreshSeverityDefinitions(env);
  // The team's region list (#465), for the same synchronous pickers.
  await refreshRegions(env);

  const routed = await dispatch(routes, request, env, ctx, url);
  if (routed) return routed;

  // --- Static SPA assets (built from web/ into ../public). ---
  // The SPA calls /api/status; a 401 there drives it to render the login screen.
  // ASSETS with not_found_handling:"single-page-application" serves index.html
  // for unknown paths so client routing works.
  // Legacy dashboard deep link (older Slack messages): /?incident=INC-n → /incidents/INC-n.
  if (request.method === "GET") {
    const legacy = legacyDashboardRedirect(url);
    if (legacy) return Response.redirect(legacy, 301);
  }

  // The worker owns /api/*: a path no route matched is a JSON 404,
  // never the SPA's index.html (which ASSETS would serve with a 200) (#398).
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    return json({ error: "not_found" }, 404);
  }

  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }

  return json({ error: "not_found" }, 404);
}

export default {
  // Web request bodies are read through `Body` (src/http/validate.ts). A field
  // reader that refuses a body throws `BadRequest`; this entry turns it into the
  // 400 it carries, so a handler reads as a straight line.
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleFetch(request, env, ctx);
    } catch (e) {
      if (e instanceof BadRequest) return e.response;
      throw e;
    }
  },

  async scheduled(
    event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    configureSeverityScheme(env);
    ctx.waitUntil(refreshRegions(env).then(() => runOncallScheduled(event, env)));
  },
} satisfies ExportedHandler<Env>;
