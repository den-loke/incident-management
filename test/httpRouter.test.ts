// The route table keeps the semantics of the if-chain it replaced: first match
// wins, an authed route answers 401 before its handler, and a handler (or a
// method nobody serves) can decline so the request falls through.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { authed, dispatch, open, type Route } from "../src/http/router";
import { routes } from "../src/http/routes";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";

const ctx = {} as ExecutionContext;
const req = (method: string, path: string, headers: Record<string, string> = {}) =>
  new Request(`https://x.test${path}`, { method, headers });
async function cookie() {
  return `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: "T_E2E", name: "Den" }), "e2e-signing-secret")}`;
}

describe("http router", () => {
  it("first matching route wins; params are the regex groups", async () => {
    const table: Route[] = [
      open("GET", /^\/a\/([^/]+)$/, ({ params }) => new Response(`first:${params[1]}`)),
      open("GET", /^\/a\/([^/]+)$/, () => new Response("second")),
    ];
    const res = await dispatch(table, req("GET", "/a/x%20y"), env as any, ctx);
    expect(await res!.text()).toBe("first:x%20y");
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
    expect(await res!.text()).toBe("U1");
  });

  it("every /api route except webhooks and route families that own their auth needs a session", () => {
    // Public by design: alert/Zendesk/Twilio webhooks (signed), and the
    // feature-request and practice families, which check auth themselves.
    const publicApi = routes
      .filter((r) => r.auth === "public" && String(r.path).includes("/api"))
      .map((r) => String(r.path));
    expect(publicApi.sort()).toEqual(
      [
        "/^\\/api\\/feature-requests/",
        "/^\\/api\\/practice\\//",
        "/api/alerts",
        "/api/alerts/zendesk",
        "/api/twilio/sms",
        "/api/twilio/voice",
      ].sort(),
    );
  });

  it("end to end: unauthenticated API calls are refused; /mcp GET stays a 405", async () => {
    expect((await SELF.fetch("https://x.test/api/status")).status).toBe(401);
    expect((await SELF.fetch("https://x.test/api/oncall/responders/r1", { method: "DELETE" })).status).toBe(401);
    const mcp = await SELF.fetch("https://x.test/mcp");
    expect(mcp.status).toBe(405);
    expect(mcp.headers.get("Allow")).toBe("POST");
  });
});
