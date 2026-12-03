import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCallback, handleLogin } from "../src/auth/oidc";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import type { Env } from "../src/env";
import type { StatusPayload } from "../src/ui/statusPage";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...(env as unknown as Env),
    SLACK_SIGNING_SECRET: SECRET,
    SLACK_TEAM_ID: TEAM,
    SLACK_CLIENT_ID: "client-id",
    SLACK_CLIENT_SECRET: "client-secret",
    ...overrides,
  } as Env;
}

async function seedIncident() {
  await env.DB.prepare("INSERT INTO components (id, name, status) VALUES (?, ?, ?)")
    .bind("cmp_api", "API", "major_outage")
    .run();
  await env.DB.prepare(
    "INSERT INTO incidents (id, name, status, created_at, resolved_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind("inc_1", "Checkout 500s", "investigating", "2026-09-02T01:00:00Z", null)
    .run();
  await env.DB.prepare(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind("iu_1", "inc_1", "Investigating elevated 500s.", "investigating", "2026-09-02T01:01:00Z")
    .run();
}

describe("dashboard auth gating", () => {
  it("returns 401 from /api/status when unauthenticated", async () => {
    const res = await SELF.fetch("https://example.com/api/status");
    expect(res.status).toBe(401);
  });

  it("login redirects to Slack authorize with the right params", () => {
    const res = handleLogin(new URL("https://dash.example.com/auth/login"), baseEnv());
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.origin + loc.pathname).toBe("https://slack.com/openid/connect/authorize");
    expect(loc.searchParams.get("client_id")).toBe("client-id");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://dash.example.com/auth/callback");
    expect(loc.searchParams.get("response_type")).toBe("code");
    expect(res.headers.get("Set-Cookie")).toContain("incident_oidc_state=");
  });

  it("bypass mode short-circuits callback to a valid session cookie", async () => {
    const bypassEnv = baseEnv({ AUTH_MODE: "bypass" });
    const url = new URL("https://dash.example.com/auth/callback");
    const res = await handleCallback(new Request(url.toString()), url, bypassEnv);
    expect(res.status).toBe(302);
    expect(res.headers.get("Set-Cookie")!).toContain(`${SESSION_COOKIE}=`);
  });
});

describe("sign-in return destination", () => {
  afterEach(() => vi.unstubAllGlobals());

  function tokenExchange() {
    const payload = btoa(JSON.stringify({ team_id: TEAM, sub: "U1", name: "Den" }));
    const exchange = vi.fn(async () => new Response(JSON.stringify({ ok: true, id_token: `header.${payload}.signature` })));
    vi.stubGlobal("fetch", exchange);
    return exchange;
  }

  it.each([
    ["/insights?period=7d", "/insights?period=7d"],
    ["/incidents/INC-42?source=slack", "/incidents/INC-42?source=slack"],
    ["/?incident=INC-42&source=slack", "/incidents/INC-42?source=slack"],
    ["/?incident=INC-42#/insights", "/insights"],
    ["/status", "/status"],
    ["https://evil.example/insights", "/"],
    ["//evil.example/insights", "/"],
    ["/\\\\evil.example/insights", "/"],
    ["/auth/logout", "/"],
    ["/api/status", "/"],
  ])("returns %s to %s after a real OIDC exchange", async (requested, expected) => {
    const login = new URL("https://dash.example.com/auth/login");
    login.searchParams.set("returnTo", requested);
    const start = handleLogin(login, baseEnv());
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    const cookie = start.headers.get("Set-Cookie")!.split(";")[0];
    const callback = new URL("https://dash.example.com/auth/callback?code=code&returnTo=https://evil.example");
    callback.searchParams.set("state", state);
    const exchange = tokenExchange();
    const res = await handleCallback(new Request(callback, { headers: { Cookie: cookie } }), callback, baseEnv());
    expect(exchange).toHaveBeenCalledOnce();
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`https://dash.example.com${expected}`);
    expect(res.headers.get("Set-Cookie")).toContain(`${SESSION_COOKIE}=`);
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("revalidates the cookie destination at callback", async () => {
    tokenExchange();
    const callback = new URL("https://dash.example.com/auth/callback?code=code&state=state");
    const cookie = `incident_oidc_state=${encodeURIComponent(JSON.stringify({ state: "state", returnTo: "//evil.example/insights" }))}`;
    const res = await handleCallback(new Request(callback, { headers: { Cookie: cookie } }), callback, baseEnv());
    expect(res.headers.get("Location")).toBe("https://dash.example.com/");
  });

  it.each(["", "incident_oidc_state=%ZZ", "incident_oidc_state=null", "incident_oidc_state=%7B%7D"])("rejects missing/malformed state cookie %s", async (cookie) => {
    const exchange = tokenExchange();
    const callback = new URL("https://dash.example.com/auth/callback?code=code&state=state");
    const res = await handleCallback(new Request(callback, { headers: { Cookie: cookie } }), callback, baseEnv());
    expect(res.status).toBe(400);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("still rejects a mismatched CSRF state", async () => {
    const start = handleLogin(new URL("https://dash.example.com/auth/login?returnTo=/insights"), baseEnv());
    const callback = new URL("https://dash.example.com/auth/callback?code=code&state=wrong");
    const exchange = tokenExchange();
    const res = await handleCallback(new Request(callback, { headers: { Cookie: start.headers.get("Set-Cookie")!.split(";")[0] } }), callback, baseEnv());
    expect(res.status).toBe(400);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("keeps return destinations in local bypass mode", () => {
    const res = handleLogin(new URL("https://dash.example.com/auth/login?returnTo=/insights"), baseEnv({ AUTH_MODE: "bypass" }));
    expect(res.headers.get("Location")).toBe("https://dash.example.com/insights");
  });
});

describe("status API", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM incident_updates").run();
    await env.DB.prepare("DELETE FROM incidents").run();
    await env.DB.prepare("DELETE FROM components").run();
  });

  it("returns the status payload for an authenticated user", async () => {
    await seedIncident();
    const session = makeSession({ user_id: "U1", team_id: TEAM, name: "Den" });
    const cookie = `${SESSION_COOKIE}=${await signSession(session, SECRET)}`;

    const res = await SELF.fetch("https://example.com/api/status", {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as StatusPayload;
    expect(body.viewer).toMatchObject({ user_id: "U1", name: "Den" });
    expect(body.components.find((c) => c.name === "API")?.status).toBe("major_outage");
    const inc = body.incidents.find((i) => i.id === "inc_1");
    expect(inc?.name).toBe("Checkout 500s");
    expect(inc?.updates[0]?.body).toContain("Investigating elevated 500s.");
  });

  it("returns empty arrays when nothing is seeded", async () => {
    const session = makeSession({ user_id: "U1", team_id: TEAM, name: "Den" });
    const cookie = `${SESSION_COOKIE}=${await signSession(session, SECRET)}`;
    const res = await SELF.fetch("https://example.com/api/status", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as StatusPayload;
    expect(body.components).toEqual([]);
    expect(body.incidents).toEqual([]);
  });
});
