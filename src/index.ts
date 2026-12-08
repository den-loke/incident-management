/// <reference types="@cloudflare/workers-types" />
// Worker entry point. HTTP requests go through the route table in src/http
// (one file per feature area); whatever no route takes falls through to the
// static SPA. Time-driven work runs from the cron triggers.
import type { Env } from "./env";
import { legacyDashboardRedirect } from "./auth/oidc";
import { runOncallScheduled } from "./oncall/cron";
import { json } from "./http/respond";
import { dispatch } from "./http/router";
import { routes } from "./http/routes";

export { Incident } from "./incident";
export { IncidentCounter } from "./counter";

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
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

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return json({ error: "not_found" }, 404);
  },

  async scheduled(
    event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(runOncallScheduled(event, env));
  },
} satisfies ExportedHandler<Env>;
