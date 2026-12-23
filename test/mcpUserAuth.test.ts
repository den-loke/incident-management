import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  __setEmaFetch,
  __setEmailLookup,
  emailInDomain,
  authenticateUserToken,
  emaConfig,
  handleTokenRequest,
  sameResource,
  type SlackUserByEmail,
} from "../src/mcp/userAuth";
import { createAgentToken } from "../src/mcp/agentTokens";
import { changeByLabel, changeByPlainLabel } from "../src/slack/escape";
import { __setUsergroupClient } from "../src/teams/service";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

// Unique per file: shared D1 (isolatedStorage:false).
const ISSUER = "https://identity.anthropic.com/issuers/e2e-issuer"; // vitest.config.ts
const JWKS_URI = "https://identity.anthropic.com/issuers/e2e-issuer/jwks";
const ORIGIN = "https://x.example";
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const PERSON = "U0EMATEST1";
const PERSON_EMAIL = "pat@example.com";
const AGENT_CREATOR = "U_EMA_TEST_CREATOR";

let es: CryptoKeyPair;
let rs: CryptoKeyPair;
let other: CryptoKeyPair;
let jwks: JsonWebKey[] = [];
let fetches: string[] = [];
let directory: Record<string, SlackUserByEmail | "error"> = {};

const enc = new TextEncoder();
const b64url = (b: Uint8Array | string) =>
  btoa(typeof b === "string" ? b : String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function sign(
  claims: Record<string, unknown>,
  opts: { alg?: "ES256" | "RS256" | "HS256" | "none"; kid?: string; typ?: string; key?: CryptoKey } = {},
): Promise<string> {
  const alg = opts.alg ?? "ES256";
  const header = { alg, typ: opts.typ ?? "oauth-id-jag+jwt", kid: opts.kid ?? (alg === "RS256" ? "rs-1" : "es-1") };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  if (alg === "none") return `${input}.AA`;
  if (alg === "HS256") return `${input}.${b64url(new Uint8Array(32))}`;
  const key = opts.key ?? (alg === "RS256" ? rs.privateKey : es.privateKey);
  const sig = await crypto.subtle.sign(
    alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", hash: "SHA-256" },
    key,
    enc.encode(input),
  );
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

let jtiSeq = 0;
function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  jtiSeq += 1;
  return {
    iss: ISSUER, sub: "claude-user-1", aud: ORIGIN, client_id: CLIENT, jti: `jti-ema-${Date.now()}-${jtiSeq}`,
    iat: now, exp: now + 300, email: PERSON_EMAIL, resource: `${ORIGIN}/mcp`, ...over,
  };
}

function tokenRequest(form: Record<string, string>): Request {
  return new Request(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
}
const exchange = (assertion: string, extra: Record<string, string> = {}) =>
  SELF.fetch(tokenRequest({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", client_id: CLIENT, assertion, ...extra }));

async function mcp(token: string, body: unknown) {
  return SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function fakeIssuer(url: string): Promise<Response> {
  fetches.push(url);
  if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URI });
  if (url === JWKS_URI) return Response.json({ keys: jwks });
  return new Response("nope", { status: 404 });
}

beforeAll(async () => {
  es = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  rs = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  )) as CryptoKeyPair;
  other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  jwks = [
    { ...(await crypto.subtle.exportKey("jwk", es.publicKey) as JsonWebKey), kid: "es-1" } as JsonWebKey,
    { ...(await crypto.subtle.exportKey("jwk", rs.publicKey) as JsonWebKey), kid: "rs-1" } as JsonWebKey,
  ];
  __setEmaFetch(fakeIssuer);
  __setEmailLookup(async (_env, email) => {
    const hit = directory[email.toLowerCase()];
    if (hit === "error") throw new Error("slack down");
    return hit ?? null;
  });
});
afterEach(() => {
  directory = { [PERSON_EMAIL]: { id: PERSON, team_id: "T_E2E" } };
});
afterAll(async () => {
  __setEmaFetch(null);
  __setEmailLookup(null);
  __setUsergroupClient(null);
  await env.DB.prepare("DELETE FROM mcp_user_tokens WHERE slack_user_id LIKE 'U0EMATEST%'").run();
  await env.DB.prepare("DELETE FROM mcp_assertion_jtis WHERE jti LIKE 'jti-ema-%'").run();
  await env.DB.prepare("DELETE FROM mcp_agent_tokens WHERE created_by = ?").bind(AGENT_CREATOR).run();
});
directory = { [PERSON_EMAIL]: { id: PERSON, team_id: "T_E2E" } };

describe("per-user MCP sign-in through Claude (#382)", () => {
  it("publishes discovery documents that point Claude at the token endpoint", async () => {
    const prm = await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource`)).json<any>();
    expect(prm).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    const prmPath = await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(prmPath.status).toBe(200);
    const as = await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json<any>();
    expect(as.issuer).toBe(ORIGIN);
    expect(as.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(as.grant_types_supported).toContain("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(as.authorization_grant_profiles_supported).toContain("urn:ietf:params:oauth:grant-profile:id-jag");
    // The fields Claude's connector discovery needs (#588), as in Claude's EMA docs.
    expect(as).toMatchObject({
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("the advertised authorization endpoint answers with an OAuth error and never redirects (#588)", async () => {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      redirect_uri: "https://evil.example/callback",
      state: "s", code_challenge: "c", code_challenge_method: "S256",
    });
    for (const res of [
      await SELF.fetch(`${ORIGIN}/oauth/authorize?${q}`, { redirect: "manual" }),
      await SELF.fetch(`${ORIGIN}/oauth/authorize`, { method: "POST", body: q, redirect: "manual" }),
    ]) {
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      const body = await res.json<any>();
      expect(body.error).toBe("access_denied");
      expect(body.error_description).toContain("Enterprise Managed Auth");
    }
  });

  it("the token endpoint still refuses the authorization_code and refresh_token grants (#588)", async () => {
    for (const grant_type of ["authorization_code", "refresh_token"]) {
      const res = await SELF.fetch(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type, code: "x", refresh_token: "x", client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata" }),
      });
      expect(res.status).toBe(400);
      expect((await res.json<any>()).error).toBe("unsupported_grant_type");
    }
  });

  it("an unauthenticated /mcp call gets a 401 naming the resource metadata", async () => {
    const res = await SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
  });

  it("exchanges a valid ES256 or RS256 assertion for a short-lived token, and the person acts as themselves", async () => {
    for (const alg of ["ES256", "RS256"] as const) {
      const res = await exchange(await sign(claims(), { alg }));
      expect(res.status, alg).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.json<any>();
      expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
      expect(body.access_token).toMatch(/^imcpu_/);
      const ping = await mcp(body.access_token, { jsonrpc: "2.0", id: 1, method: "ping" });
      expect(ping.status).toBe(200);
    }
    const audit = await env.DB.prepare(
      "SELECT actor FROM audit_log WHERE action = 'mcp_user_token.issue' AND target_id = ? ORDER BY at DESC LIMIT 1",
    ).bind(PERSON).first<{ actor: string }>();
    expect(audit?.actor).toBe(`claude:${PERSON}`);
  });

  it("a person's actions are credited to them by mention, and audited as claude:<id>", async () => {
    const slack = new FakeSlackClient();
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setDashboardSlackClient(() => slack);
    const { access_token } = await (await exchange(await sign(claims()))).json<any>();
    const raised = await (await mcp(access_token, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "raise_incident", arguments: { name: "EMA attribution check", body: "checking attribution" } },
    })).json<any>();
    expect(raised.result.isError).toBe(false);
    const id = JSON.parse(raised.result.content[0].text).incident_id as string;
    const posted = await (await mcp(access_token, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "post_update", arguments: { incident_id: id, body: "Looking into it" } },
    })).json<any>();
    expect(posted.result.isError).toBe(false);
    const upd = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE '%Looking into it%'")
      .bind(id).first<{ body: string }>();
    expect(upd?.body).toBe(`<@${PERSON}> (via Claude): Looking into it`);
    const sev = await (await mcp(access_token, {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "set_severity", arguments: { incident_id: id, severity: "sev1" } },
    })).json<any>();
    expect(sev.result.isError).toBe(false);
    const sevNote = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE 'Severity set to%'")
      .bind(id).first<{ body: string }>();
    expect(sevNote?.body).toBe(`Severity set to SEV1 · Major by <@${PERSON}> (via Claude).`);
    expect(slack.posted.some((p) => p.text.includes(`by <@${PERSON}> (via Claude)`))).toBe(true);
    expect(slack.posted.some((p) => p.text.includes("(agent)"))).toBe(false);
    const rows = await env.DB.prepare("SELECT actor, action, detail FROM audit_log WHERE target_id = ? ORDER BY at").bind(id).all<any>();
    expect(rows.results.map((r) => r.actor)).toEqual([`claude:${PERSON}`, `claude:${PERSON}`, `claude:${PERSON}`]);
    expect(JSON.parse(rows.results[0].detail).via).toBe("claude");
    __resetIncidentClientOverrides();
    __setDashboardSlackClient(undefined);
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
    for (const t of ["incident_updates", "incident_channels", "incident_messages", "incident_roles"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  });

  it("refuses assertions that fail any check", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, Promise<string>, string?][] = [
      ["untrusted issuer", sign(claims({ iss: "https://identity.anthropic.com/issuers/someone-else" }))],
      ["wrong audience", sign(claims({ aud: "https://elsewhere.example" }))],
      ["wrong client_id claim", sign(claims({ client_id: "https://claude.ai/oauth/other" }))],
      ["expired", sign(claims({ exp: now - 120 }))],
      ["issued in the future", sign(claims({ iat: now + 600 }))],
      ["no sub", sign(claims({ sub: undefined }))],
      ["no jti", sign(claims({ jti: undefined }))],
      ["wrong typ", sign(claims(), { typ: "JWT" })],
      ["alg none", sign(claims(), { alg: "none" })],
      ["alg HS256", sign(claims(), { alg: "HS256" })],
      ["signed by an unknown key", sign(claims(), { key: other.privateKey })],
      ["unknown kid", sign(claims(), { kid: "nope" })],
      ["wrong resource claim", sign(claims({ resource: "https://x.example/other" }))],
      ["no email", sign(claims({ email: undefined }))],
      ["email outside the domain", sign(claims({ email: "pat@evil.example" }))],
      ["lookalike subdomain", sign(claims({ email: "pat@sub.example.com" }))],
      ["unverified email", sign(claims({ email_verified: false }))],
      ["no Slack user", sign(claims({ email: "nobody@example.com" }))],
      ["not a JWT", Promise.resolve("not-a-jwt")],
    ];
    for (const [label, jwt] of cases) {
      const res = await exchange(await jwt);
      expect(res.status, label).toBe(400);
      expect((await res.json<any>()).error, label).toBe("invalid_grant");
    }
  });

  it("refuses deactivated users, bots, another workspace, and fails closed when Slack is down", async () => {
    for (const [label, entry] of [
      ["deactivated", { id: PERSON, deleted: true }],
      ["bot", { id: PERSON, is_bot: true }],
      ["other workspace", { id: PERSON, team_id: "T_OTHER" }],
      ["slack down", "error"],
    ] as const) {
      directory = { [PERSON_EMAIL]: entry as SlackUserByEmail | "error" };
      const res = await exchange(await sign(claims()));
      expect(res.status, label).toBe(400);
      expect((await res.json<any>()).error, label).toBe("invalid_grant");
    }
  });

  it("audits refusals of signed assertions only, never unsigned junk", async () => {
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'mcp_user_token.refuse'").first<{ n: number }>())!.n;
    const before = await count();
    await exchange("junk.junk.junk");
    await exchange(await sign(claims(), { key: other.privateKey }));
    expect(await count()).toBe(before);
    await exchange(await sign(claims({ email: "pat@evil.example" })));
    expect(await count()).toBe(before + 1);
    await env.DB.prepare("DELETE FROM audit_log WHERE action = 'mcp_user_token.refuse' AND detail LIKE '%claude-user-1%'").run();
  });

  it("accepts an assertion once only", async () => {
    const jwt = await sign(claims());
    expect((await exchange(jwt)).status).toBe(200);
    const again = await exchange(jwt);
    expect(again.status).toBe(400);
    expect((await again.json<any>()).error_description).toBe("assertion has already been used");
  });

  it("checks the grant type, client and resource parameter", async () => {
    const jwt = await sign(claims());
    expect((await (await exchange(jwt, { grant_type: "authorization_code" })).json<any>()).error).toBe("unsupported_grant_type");
    const badClient = await exchange(jwt, { client_id: "https://evil.example/client" });
    expect(badClient.status).toBe(401);
    expect((await badClient.json<any>()).error).toBe("invalid_client");
    expect((await (await exchange(jwt, { resource: `${ORIGIN}/other` })).json<any>()).error).toBe("invalid_target");
    // Trailing slash and host case don't matter.
    expect((await exchange(await sign(claims()), { resource: "https://X.EXAMPLE/mcp/" })).status).toBe(200);
  });

  it("an unknown or expired access token is refused; bot tokens keep working", async () => {
    expect((await mcp("imcpu_doesnotexist", { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    const { access_token } = await (await exchange(await sign(claims()))).json<any>();
    await env.DB.prepare("UPDATE mcp_user_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE slack_user_id = ?").bind(PERSON).run();
    expect((await mcp(access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);

    __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? [AGENT_CREATOR] : []), setUsers: async () => {} });
    const agent = await createAgentToken(env as any, "ema-test-agent", AGENT_CREATOR);
    expect((await mcp(agent.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
  });

  it("switching sign-in off, or changing the issuer, cuts off tokens already issued", async () => {
    const { access_token } = await (await exchange(await sign(claims()))).json<any>();
    expect(await authenticateUserToken(env as any, access_token)).toMatchObject({ slackUserId: PERSON });
    expect(await authenticateUserToken({ ...env, MCP_ALLOWED_EMAIL_DOMAIN: "" } as any, access_token)).toBeNull();
    expect(await authenticateUserToken({ ...env, MCP_EMA_ISSUER: "" } as any, access_token)).toBeNull();
    expect(await authenticateUserToken({ ...env, MCP_EMA_ISSUER: "https://identity.anthropic.com/issuers/rotated" } as any, access_token)).toBeNull();
  });

  it("refuses an assertion valid for more than a day, and an oversized request before reading it", async () => {
    const far = await exchange(await sign(claims({ exp: Math.floor(Date.now() / 1000) + 3 * 86_400 })));
    expect((await far.json<any>()).error_description).toBe("assertion expiry is too far ahead");
    const big = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "999999" },
      body: "x".repeat(20_000),
    });
    expect((await big.json<any>()).error_description).toBe("request is too large");
  });

  it("is off, with nothing published, when the issuer or domain isn't configured", async () => {
    const off = { ...env, MCP_ALLOWED_EMAIL_DOMAIN: "" } as any;
    expect(emaConfig(off)).toBeNull();
    expect(emaConfig({ ...env, MCP_EMA_ISSUER: "https://idp.example.com" } as any)).toBeNull(); // Claude issuers only
    const res = await handleTokenRequest(
      tokenRequest({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", client_id: CLIENT, assertion: await sign(claims()) }),
      off,
    );
    expect(res.status).toBe(400);
    expect((await res.json<any>()).error_description).toBe("per-user sign-in is not enabled on this server");
  });

  it("helpers: domain match is exact, resource match ignores slash, case and default port", () => {
    expect(emailInDomain("a@Example.com", "example.com")).toBe(true);
    expect(emailInDomain("a@example.com.evil", "example.com")).toBe(false);
    expect(emailInDomain("example.com", "example.com")).toBe(false);
    expect(sameResource("https://X.example:443/mcp/", "https://x.example/mcp")).toBe(true);
    expect(sameResource("https://x.example/mcp2", "https://x.example/mcp")).toBe(false);
  });

  it("an agent named like a person's mention can't pass as that person, in Slack or on the timeline", () => {
    const spoof = "<@U0EMATEST1> (via Claude)";
    expect(changeByLabel(spoof)).not.toContain("<@U0EMATEST1>");
    expect(changeByLabel(spoof)).toContain("(agent)");
    expect(changeByPlainLabel(spoof)).toBe("@U0EMATEST1 (via Claude) (agent)");
    expect(changeByPlainLabel({ slackUserId: "U0EMATEST1" })).toBe("<@U0EMATEST1> (via Claude)");
    expect(changeByLabel({ slackUserId: "<!channel>" })).toBe("someone (via Claude)");
  });

  it("fetches the issuer's keys through its discovery document and caches them", () => {
    expect(fetches[0]).toBe(`${ISSUER}/.well-known/openid-configuration`);
    expect(fetches[1]).toBe(JWKS_URI);
  });
});

// The real fetch path, not the test override (#590): production failed every
// token request with "could not fetch the issuer's signing keys" because the
// Workers runtime rejects fetch's redirect "error". Here the network is stubbed,
// but each call still builds a real Request from the worker's options, so the
// runtime validates them exactly as it does in production.
describe("issuer keys over the runtime's own fetch (#590)", () => {
  const exchangeDirect = async (assertion: string) =>
    handleTokenRequest(tokenRequest({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", client_id: CLIENT, assertion }), env as any);
  let inits: RequestInit[] = [];
  const stubNetwork = (respond: (url: string) => Response) =>
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init); // throws on an option the runtime rejects
      inits.push(init ?? {});
      return respond(req.url);
    });
  afterEach(() => {
    vi.unstubAllGlobals();
    inits = [];
    __setEmaFetch(fakeIssuer);
  });

  it("fetches discovery and keys without redirect \"error\", and the exchange succeeds", async () => {
    __setEmaFetch(null);
    stubNetwork((url) => (url === `${ISSUER}/.well-known/openid-configuration` ? Response.json({ issuer: ISSUER, jwks_uri: JWKS_URI }) : url === JWKS_URI ? Response.json({ keys: jwks }) : new Response("nope", { status: 404 })));
    const res = await exchangeDirect(await sign(claims()));
    const body = await res.json<any>();
    expect(body.error_description).toBeUndefined();
    expect(res.status).toBe(200);
    expect(body.access_token).toMatch(/^imcpu_/);
    expect(inits.length).toBe(2);
    for (const i of inits) expect(i.redirect).toBe("manual");
  });

  it("refuses a redirect instead of following it, and logs the failing step without the assertion", async () => {
    __setEmaFetch(null);
    stubNetwork((url) => (url === `${ISSUER}/.well-known/openid-configuration`
      ? new Response(null, { status: 302, headers: { location: "https://evil.example/conf" } })
      : new Response("nope", { status: 404 })));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const assertion = await sign(claims());
    const res = await exchangeDirect(assertion);
    expect(res.status).toBe(400);
    expect((await res.json<any>()).error_description).toBe("could not fetch the issuer's signing keys");
    expect(inits.length).toBe(1); // the redirect target was never fetched
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[mcp-auth]"));
    expect(lines.some((l) => l.includes("discovery: HTTP 302"))).toBe(true);
    expect(lines.join("\n")).not.toContain(assertion.split(".")[1]);
    log.mockRestore();
  });
});

