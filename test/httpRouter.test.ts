// The route table (#421) keeps the semantics of the if-chain it replaced: first
// match wins, an authed route answers 401 before its handler, and a handler (or
// a method nobody serves) can decline so the request falls through.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { authed, dispatch, open, type Route } from "../src/http/router";
import { routes } from "../src/http/routes";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";

const ctx = {} as ExecutionContext;
const req = (method: string, path: string, headers: Record<string, string> = {}) =>
  new Request(`https://x.test${path}`, { method, headers });
async function cookie() {
  return `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U_HTTPROUTER", team_id: "T_E2E", name: "Router" }), "e2e-signing-secret")}`;
}

describe("http router", () => {
  it("first matching route wins; params are the raw regex groups", async () => {
    const table: Route[] = [
      open("GET", /^\/a\/([^/]+)$/, ({ params }) => new Response(`first:${params[1]}`)),
      open("GET", /^\/a\/([^/]+)$/, () => new Response("second")),
    ];
    const res = await dispatch(table, req("GET", "/a/x%20y"), env as any, ctx);
    expect(await res!.text()).toBe("first:x%20y");
  });

  it("an exact path does not match a longer one", async () => {
    const table: Route[] = [open("GET", "/a", () => new Response("a"))];
    expect(await dispatch(table, req("GET", "/a/b"), env as any, ctx)).toBeNull();
  });

  it("a method nobody serves falls through (null), it is not a 405", async () => {
    const table: Route[] = [open("POST", "/a", () => new Response("post"))];
    expect(await dispatch(table, req("GET", "/a"), env as any, ctx)).toBeNull();
  });

  it("a handler returning null hands the request to the next route", async () => {
    const table: Route[] = [
      open("*", "/a", () => null),
      open("GET", "/a", () => new Response("next")),
    ];
    expect(await (await dispatch(table, req("GET", "/a"), env as any, ctx))!.text()).toBe("next");
  });

  it("an authed route answers 401 without running its handler", async () => {
    let ran = false;
    const table: Route[] = [authed("GET", "/a", () => ((ran = true), new Response("in")))];
    const res = await dispatch(table, req("GET", "/a"), env as any, ctx);
    expect(res!.status).toBe(401);
    expect(await res!.json()).toEqual({ error: "unauthorized" });
    expect(ran).toBe(false);
  });

  it("an authed route gets the session", async () => {
    const table: Route[] = [authed("GET", "/a", ({ session }) => new Response(session.user_id))];
    const res = await dispatch(table, req("GET", "/a", { Cookie: await cookie() }), env as any, ctx);
    expect(await res!.text()).toBe("U_HTTPROUTER");
  });

  it("only these routes are public; everything else needs a session", () => {
    // Public by design: Slack, alert, Zendesk and Twilio webhooks (signed), the
    // sign-in pages, the severity labels, MCP (bearer token) and its sign-in
    // documents, and the feature-request and practice families, which check
    // auth themselves. A newly public route must be added here on purpose.
    const publicRoutes = routes
      .filter((r) => r.auth === "public")
      .map((r) => `${r.methods.join(",")} ${String(r.path)}`);
    expect(publicRoutes.sort()).toEqual(
      [
        "POST /slack/events",
        "POST /slack/interactivity",
        "POST /slack/commands",
        "GET /auth/login",
        "GET /auth/callback",
        "GET /auth/logout",
        "POST /api/alerts",
        "POST /api/alerts/zendesk",
        "POST /api/twilio/sms",
        "POST /api/twilio/voice",
        "* /^\\/api\\/feature-requests/",
        "* /^\\/api\\/practice\\//",
        "* /mcp",
        "POST /mcp",
        "GET /^\\/\\.well-known\\/oauth-protected-resource(?:\\/mcp)?$/",
        "GET /.well-known/oauth-authorization-server",
        "GET /oauth/authorize",
        "POST /oauth/authorize",
        "POST /oauth/token",
        "GET /api/severity-scheme",
        "GET /api/app-mode",
      ].sort(),
    );
  });

  it("end to end: unauthenticated API calls are refused before any work", async () => {
    expect((await SELF.fetch("https://x.test/api/status")).status).toBe(401);
    expect((await SELF.fetch("https://x.test/api/oncall/responders/r1", { method: "DELETE" })).status).toBe(401);
    // Any method on these any-method paths needs a session, as before.
    expect((await SELF.fetch("https://x.test/api/oncall/responders/r1")).status).toBe(401);
    expect((await SELF.fetch("https://x.test/api/incidents/INC-0/postmortem", { method: "DELETE" })).status).toBe(401);
  });

  it("end to end: /mcp GET stays a 405 with Allow: POST", async () => {
    const mcp = await SELF.fetch("https://x.test/mcp");
    expect(mcp.status).toBe(405);
    expect(mcp.headers.get("Allow")).toBe("POST");
  });

  it("end to end: a signed-in method no route serves falls through to the JSON 404", async () => {
    const res = await SELF.fetch("https://x.test/api/oncall/responders/r1", { headers: { Cookie: await cookie() } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});
