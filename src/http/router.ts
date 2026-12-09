/// <reference types="@cloudflare/workers-types" />
// A small ordered route table for the Worker's HTTP surface.
//
// Semantics are those of the if-chain it replaced, on purpose:
//  - Routes are tried in order; the first whose method and path match runs.
//  - An `authed` route answers 401 before its handler when there is no Slack
//    session. Auth is decided here once instead of in every handler.
//  - A handler may return null ("not mine"): matching carries on with the next
//    route, and a request nobody takes falls through to the static SPA assets.
//    So a GET on a POST-only API path still gets the SPA, as before.
//    The session check comes first, though: without a session, an `authed`
//    route answers 401 on a path match even if its handler would have
//    declined. To let unauthenticated requests fall through, narrow the route's
//    methods instead of declining inside the handler.
//  - A handler may throw `BadRequest` (src/http/validate.ts); its response is
//    returned as-is.

import type { Env } from "../env";
import { getSession } from "../auth/oidc";
import type { Session } from "../auth/session";
import { json } from "./respond";
import { BadRequest } from "./validate";

export interface RouteContext {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  url: URL;
  /** Regex capture groups of the path (index 1 is the first group), raw (not URI-decoded). */
  params: string[];
}

export interface AuthedContext extends RouteContext {
  session: Session;
}

type Result = Response | null | Promise<Response | null>;

/** "*" matches any method. */
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*";

export interface Route {
  methods: readonly Method[];
  /** Exact path, or a regex over the whole pathname. */
  path: string | RegExp;
  auth: "session" | "public";
  handler: (c: AuthedContext) => Result;
}

function methods(m: Method | readonly Method[]): readonly Method[] {
  return typeof m === "string" ? [m] : m;
}

/** A route anyone may call (webhooks authenticate themselves by signature or token). */
export function open(m: Method | readonly Method[], path: string | RegExp, handler: (c: RouteContext) => Result): Route {
  return { methods: methods(m), path, auth: "public", handler };
}

/** A route that needs a signed-in Slack session; 401 otherwise. */
export function authed(m: Method | readonly Method[], path: string | RegExp, handler: (c: AuthedContext) => Result): Route {
  return { methods: methods(m), path, auth: "session", handler };
}

function matchPath(path: string | RegExp, pathname: string): string[] | null {
  if (typeof path === "string") return path === pathname ? [pathname] : null;
  const m = pathname.match(path);
  return m ? [...m] : null;
}

/** Run the first route that takes the request, or null when none does. */
export async function dispatch(
  routes: readonly Route[],
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL = new URL(request.url),
): Promise<Response | null> {
  for (const route of routes) {
    if (!route.methods.includes("*") && !route.methods.includes(request.method as Method)) continue;
    const params = matchPath(route.path, url.pathname);
    if (!params) continue;
    let session: Session | null = null;
    if (route.auth === "session") {
      session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
    }
    // A public handler is typed without `session`, so it can never read one.
    let res: Response | null;
    try {
      res = await route.handler({ request, env, ctx, url, params, session: session as Session });
    } catch (e) {
      // A field reader refused the body (src/http/validate.ts).
      if (e instanceof BadRequest) return e.response;
      throw e;
    }
    if (res) return res;
  }
  return null;
}
