/// <reference types="@cloudflare/workers-types" />
// Per-user MCP identity through Claude's Enterprise Managed Auth (#382).
//
// Claude presents a signed identity assertion (an ID-JAG, "Identity Assertion
// JWT Authorization Grant") for the person using the connector. This module is
// the small authorization server that checks it and swaps it for a short-lived
// access token for /mcp, tied to the person's Slack user.
//
// Spec: MCP extension io.modelcontextprotocol/enterprise-managed-authorization
// (revision 2026-07-28) and draft-ietf-oauth-identity-assertion-authz-grant-06.
//
// Maintainer decisions on #382: trust Claude-issued assertions only, limited to
// one email domain set in deploy configuration (never committed); refuse an
// assertion with no email or no matching Slack user; bot tokens keep working.
// If MCP_EMA_ISSUER or MCP_ALLOWED_EMAIL_DOMAIN is unset, every assertion is
// refused and none of the discovery endpoints are served.

import type { Env } from "../env";
import { D1Db } from "../status/d1";

export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const ID_JAG_PROFILE = "urn:ietf:params:oauth:grant-profile:id-jag";
const ID_JAG_TYP = "oauth-id-jag+jwt";
/** Claude's assertion issuers live under this prefix, one per Claude organization. */
export const CLAUDE_ISSUER_PREFIX = "https://identity.anthropic.com/issuers/";
/** The fixed client ids Claude uses at the token endpoint (no dynamic registration). */
export const CLAUDE_CLIENT_IDS: readonly string[] = [
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client",
];
const SKEW_S = 60;
export const ACCESS_TOKEN_TTL_S = 3600;
const MAX_ASSERTION_CHARS = 16_384;
const JWKS_TTL_MS = 10 * 60 * 1000;
/** An unknown key id refetches the keys, but not more than once a minute. */
const JWKS_MIN_REFRESH_MS = 60 * 1000;

export interface EmaConfig {
  issuer: string;
  domain: string;
}

/** The pinned issuer and allowed email domain, or null when per-user sign-in is off. */
export function emaConfig(env: Env): EmaConfig | null {
  const issuer = (env.MCP_EMA_ISSUER ?? "").trim();
  const domain = (env.MCP_ALLOWED_EMAIL_DOMAIN ?? "").trim().toLowerCase().replace(/^@/, "");
  if (!issuer || !domain) return null;
  // Claude-issued assertions only: an issuer outside Claude's is a misconfiguration.
  if (!issuer.startsWith(CLAUDE_ISSUER_PREFIX) || issuer.length <= CLAUDE_ISSUER_PREFIX.length) return null;
  return { issuer, domain };
}

// --- Discovery documents -----------------------------------------------------

export function mcpResource(origin: string): string {
  return `${origin}/mcp`;
}

/** RFC 9728 protected resource metadata for /mcp. */
export function protectedResourceMetadata(origin: string): Record<string, unknown> {
  return {
    resource: mcpResource(origin),
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    resource_name: "Incident management",
  };
}

/**
 * RFC 8414 authorization server metadata, advertising the ID-JAG grant.
 *
 * Shaped like the minimum in Claude's Enterprise Managed Auth docs (#588):
 * Claude's connector discovery stopped at "couldn't get a client ID" without
 * an `authorization_endpoint` and `response_types_supported` (both REQUIRED by
 * RFC 8414). The endpoint exists but only explains that interactive sign-in
 * isn't offered, and the token endpoint still accepts the jwt-bearer grant
 * only: `authorization_code` and `refresh_token` are listed as in the docs'
 * example and are refused there with unsupported_grant_type.
 */
export function authorizationServerMetadata(origin: string): Record<string, unknown> {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token", JWT_BEARER_GRANT],
    authorization_grant_profiles_supported: [ID_JAG_PROFILE],
    token_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    code_challenge_methods_supported: ["S256"],
  };
}

/** The 401 challenge pointing a client at the protected resource metadata. */
export function wwwAuthenticate(origin: string): string {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}

// --- Injectable network calls (tests replace these) ---------------------------

type Fetcher = (url: string) => Promise<Response>;
let fetcherOverride: Fetcher | null = null;
/** Tests: replace the fetch used for the issuer's discovery document and JWKS. */
export function __setEmaFetch(f: Fetcher | null): void {
  fetcherOverride = f;
  jwksCache.clear();
}
/**
 * How the issuer's documents are fetched. Never follow a redirect, but with
 * "manual", not "error": the Workers runtime throws on redirect "error"
 * ("Invalid redirect value…") without the fetch_redirect_error flag, so every
 * key fetch failed before leaving the worker (#590). A 3xx is refused below
 * like any other non-2xx.
 */
export const EMA_FETCH_INIT: RequestInit = { redirect: "manual", headers: { accept: "application/json" } };
function emaFetch(url: string): Promise<Response> {
  return fetcherOverride ? fetcherOverride(url) : fetch(url, EMA_FETCH_INIT);
}

/** A failed step of the key fetch, logged with its status (never an assertion or token). */
class KeyFetchError extends Error {
  constructor(readonly step: "discovery" | "jwks", readonly detail: string) {
    super(`${step}: ${detail}`);
  }
}

export interface SlackUserByEmail {
  id: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_app_user?: boolean;
}
type EmailLookup = (env: Env, email: string) => Promise<SlackUserByEmail | null>;
let lookupOverride: EmailLookup | null = null;
/** Tests: replace the Slack users.lookupByEmail call. */
export function __setEmailLookup(f: EmailLookup | null): void {
  lookupOverride = f;
}

/** Slack users.lookupByEmail (needs the users:read.email scope). Null when no user has that email. */
async function slackLookupByEmail(env: Env, email: string): Promise<SlackUserByEmail | null> {
  const res = await fetch("https://slack.com/api/users.lookupByEmail", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    },
    body: new URLSearchParams({ email }).toString(),
  });
  const data = (await res.json()) as { ok: boolean; error?: string; user?: SlackUserByEmail };
  if (!data.ok) {
    if (data.error === "users_not_found") return null;
    throw new Error(`slack users.lookupByEmail failed: ${data.error}`);
  }
  return data.user ?? null;
}

// --- JWT checks ---------------------------------------------------------------

function b64urlBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64urlJson(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface Jwk extends JsonWebKey {
  kid?: string;
}
const jwksCache = new Map<string, { keys: Jwk[]; at: number }>();

/** The issuer's signing keys, via <iss>/.well-known/openid-configuration → jwks_uri. */
async function issuerKeys(issuer: string, refresh: boolean): Promise<Jwk[]> {
  const cached = jwksCache.get(issuer);
  if (cached && Date.now() - cached.at < (refresh ? JWKS_MIN_REFRESH_MS : JWKS_TTL_MS)) return cached.keys;
  const get = async (step: "discovery" | "jwks", url: string): Promise<Record<string, unknown>> => {
    let res: Response;
    try {
      res = await emaFetch(url);
    } catch (e) {
      throw new KeyFetchError(step, `fetch threw ${String(e).slice(0, 200)}`);
    }
    // 3xx included: redirects are never followed.
    if (res.status < 200 || res.status > 299) throw new KeyFetchError(step, `HTTP ${res.status}`);
    try {
      const body = (await res.json()) as unknown;
      if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
    } catch {
      /* fall through */
    }
    throw new KeyFetchError(step, `HTTP ${res.status}, body is not a JSON object`);
  };
  const conf = await get("discovery", `${issuer}/.well-known/openid-configuration`);
  if (conf.issuer !== issuer) throw new KeyFetchError("discovery", "returned a different issuer");
  if (typeof conf.jwks_uri !== "string" || !conf.jwks_uri.startsWith("https://")) throw new KeyFetchError("discovery", "no https jwks_uri");
  const jwks = await get("jwks", conf.jwks_uri);
  const keys = Array.isArray(jwks.keys) ? (jwks.keys as Jwk[]) : [];
  jwksCache.set(issuer, { keys, at: Date.now() });
  return keys;
}

const ALGS = {
  RS256: { kty: "RSA", importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verifyAlg: { name: "RSASSA-PKCS1-v1_5" } },
  ES256: { kty: "EC", importAlg: { name: "ECDSA", namedCurve: "P-256" }, verifyAlg: { name: "ECDSA", hash: "SHA-256" } },
} as const;
type Alg = keyof typeof ALGS;

async function verifySignature(alg: Alg, jwk: Jwk, signingInput: string, sig: Uint8Array): Promise<boolean> {
  const a = ALGS[alg];
  if (jwk.kty !== a.kty) return false;
  if (alg === "ES256" && jwk.crv !== "P-256") return false;
  try {
    const { kid: _kid, alg: _alg, use: _use, key_ops: _ops, ...material } = jwk;
    const key = await crypto.subtle.importKey("jwk", material, a.importAlg, false, ["verify"]);
    return await crypto.subtle.verify(a.verifyAlg, key, sig, new TextEncoder().encode(signingInput));
  } catch {
    return false;
  }
}

/** Compare two resource URLs ignoring a trailing slash, host case and a default port. */
export function sameResource(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      const x = new URL(u);
      return `${x.protocol}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, "")}${x.search}`;
    } catch {
      return null;
    }
  };
  const na = norm(a);
  return na !== null && na === norm(b);
}

export interface AssertionClaims {
  iss: string;
  sub: string;
  jti: string;
  exp: number;
  email?: string;
  email_verified?: boolean;
  scope?: string;
}

/**
 * Check an ID-JAG in the order Claude documents: pinned issuer first (before
 * any key fetch), then signature (RS256/ES256 only), typ, audience, client_id,
 * sub, expiry and issue time, jti, resource. Returns the claims, or a reason.
 */
export async function verifyAssertion(
  cfg: EmaConfig,
  jwt: string,
  expect: { audience: string; clientId: string; resource: string; nowS: number },
): Promise<{ ok: true; claims: AssertionClaims } | { ok: false; reason: string }> {
  const parts = jwt.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return { ok: false, reason: "assertion is not a signed JWT" };
  const header = b64urlJson(parts[0]);
  const claims = b64urlJson(parts[1]);
  if (!header || !claims) return { ok: false, reason: "assertion is not a signed JWT" };

  if (claims.iss !== cfg.issuer) return { ok: false, reason: "assertion issuer is not trusted" };

  const alg = header.alg;
  if (alg !== "RS256" && alg !== "ES256") return { ok: false, reason: "assertion must be signed with RS256 or ES256" };
  let sig: Uint8Array;
  try {
    sig = b64urlBytes(parts[2]);
  } catch {
    return { ok: false, reason: "assertion signature is malformed" };
  }
  const signingInput = `${parts[0]}.${parts[1]}`;
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  let verified = false;
  try {
    for (const refresh of [false, true]) {
      const keys = (await issuerKeys(cfg.issuer, refresh)).filter((k) => !kid || k.kid === kid);
      for (const k of keys) {
        if (await verifySignature(alg, k, signingInput, sig)) {
          verified = true;
          break;
        }
      }
      // Refetch once only when the key id is unknown (a key rotation).
      if (verified || keys.length > 0) break;
    }
  } catch (e) {
    // Which step failed and how, for `wrangler tail`. The issuer is public; the
    // assertion and any token are never logged.
    console.log(`[mcp-auth] issuer keys for ${cfg.issuer}: ${e instanceof KeyFetchError ? e.message : String(e).slice(0, 200)}`);
    return { ok: false, reason: "could not fetch the issuer's signing keys" };
  }
  if (!verified) return { ok: false, reason: "assertion signature is invalid" };

  if (typeof header.typ !== "string" || header.typ.toLowerCase() !== ID_JAG_TYP) return { ok: false, reason: `assertion typ must be ${ID_JAG_TYP}` };
  const aud = claims.aud;
  const audOk = aud === expect.audience || (Array.isArray(aud) && aud.length === 1 && aud[0] === expect.audience);
  if (!audOk) return { ok: false, reason: "assertion audience is not this server" };
  if (claims.client_id !== expect.clientId) return { ok: false, reason: "assertion client_id does not match the request" };
  if (typeof claims.sub !== "string" || !claims.sub) return { ok: false, reason: "assertion has no sub" };
  if (typeof claims.exp !== "number" || claims.exp + SKEW_S <= expect.nowS) return { ok: false, reason: "assertion has expired" };
  // Assertions are short-lived; one valid for more than a day is refused.
  if (claims.exp > expect.nowS + 86_400) return { ok: false, reason: "assertion expiry is too far ahead" };
  if (typeof claims.iat !== "number" || claims.iat - SKEW_S > expect.nowS) return { ok: false, reason: "assertion is issued in the future" };
  if (typeof claims.jti !== "string" || !claims.jti) return { ok: false, reason: "assertion has no jti" };
  if (claims.resource !== undefined && (typeof claims.resource !== "string" || !sameResource(claims.resource, expect.resource))) {
    return { ok: false, reason: "assertion resource is not this server" };
  }
  return {
    ok: true,
    claims: {
      iss: claims.iss as string,
      sub: claims.sub,
      jti: claims.jti,
      exp: claims.exp,
      email: typeof claims.email === "string" ? claims.email : undefined,
      email_verified: typeof claims.email_verified === "boolean" ? claims.email_verified : undefined,
      scope: typeof claims.scope === "string" ? claims.scope : undefined,
    },
  };
}

/** Whether an email is in the allowed domain (exactly, not a subdomain). */
export function emailInDomain(email: string, domain: string): boolean {
  const at = email.lastIndexOf("@");
  if (at <= 0) return false;
  return email.slice(at + 1).toLowerCase() === domain;
}

// --- Token endpoint -----------------------------------------------------------

async function sha256Hex(s: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

function oauthError(error: string, description: string, status = 400): Response {
  return new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** A refusal carries `verified` when the assertion's signature checked out, so
 * only those are worth auditing (anyone can post junk to the endpoint). */
export type TokenOutcome =
  | { ok: true; slackUserId: string; sub: string }
  | { ok: false; reason: string; verified: boolean; sub?: string };

/**
 * POST /oauth/token: exchange a Claude identity assertion for an access token.
 * Every failure is invalid_grant except a wrong resource (invalid_target), an
 * unknown client (invalid_client) and an unsupported grant type, as Claude expects.
 * `onDone` lets the caller audit the outcome.
 */
export async function handleTokenRequest(
  request: Request,
  env: Env,
  onDone?: (o: TokenOutcome) => Promise<void>,
): Promise<Response> {
  const origin = new URL(request.url).origin;
  const done = async (o: TokenOutcome) => { if (onDone) await onDone(o); };
  let verifiedSub: string | undefined;
  const refuse = async (error: string, reason: string, status = 400) => {
    await done({ ok: false, reason, verified: verifiedSub !== undefined, sub: verifiedSub });
    return oauthError(error, reason, status);
  };

  const cfg = emaConfig(env);
  if (!cfg) return refuse("invalid_grant", "per-user sign-in is not enabled on this server");
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) return refuse("invalid_request", "use application/x-www-form-urlencoded");
  const maxBody = MAX_ASSERTION_CHARS + 2048;
  if (Number(request.headers.get("content-length") ?? 0) > maxBody) return refuse("invalid_request", "request is too large");
  const raw = await request.text();
  if (raw.length > maxBody) return refuse("invalid_request", "request is too large");
  const form = new URLSearchParams(raw);

  if (form.get("grant_type") !== JWT_BEARER_GRANT) return refuse("unsupported_grant_type", `grant_type must be ${JWT_BEARER_GRANT}`);
  const clientId = form.get("client_id") ?? "";
  if (!CLAUDE_CLIENT_IDS.includes(clientId)) return refuse("invalid_client", "unknown client_id", 401);
  const resource = mcpResource(origin);
  const requested = form.get("resource");
  if (requested !== null && !sameResource(requested, resource)) return refuse("invalid_target", "resource is not this server's MCP endpoint");
  const assertion = form.get("assertion") ?? "";
  if (!assertion || assertion.length > MAX_ASSERTION_CHARS) return refuse("invalid_grant", "assertion is missing or too large");

  const nowS = Math.floor(Date.now() / 1000);
  const checked = await verifyAssertion(cfg, assertion, { audience: origin, clientId, resource, nowS });
  if (!checked.ok) return refuse("invalid_grant", checked.reason);
  const c = checked.claims;
  verifiedSub = c.sub;

  // Decision on #382: no email, or no matching Slack user, is refused outright.
  if (!c.email) return refuse("invalid_grant", "assertion has no email");
  if (c.email_verified === false) return refuse("invalid_grant", "assertion email is not verified");
  if (!emailInDomain(c.email, cfg.domain)) return refuse("invalid_grant", "email is not in the allowed domain");

  let user: SlackUserByEmail | null;
  try {
    user = await (lookupOverride ?? slackLookupByEmail)(env, c.email);
  } catch {
    // Fail closed: if Slack can't say who this is, nobody is let in.
    return refuse("invalid_grant", "could not look up the Slack user");
  }
  if (!user || !/^[UW][A-Z0-9]{2,}$/.test(user.id)) return refuse("invalid_grant", "no Slack user has this email");
  if (user.deleted) return refuse("invalid_grant", "the Slack user is deactivated");
  if (user.is_bot || user.is_app_user) return refuse("invalid_grant", "the Slack user is a bot");
  if (env.SLACK_TEAM_ID && user.team_id && user.team_id !== env.SLACK_TEAM_ID) return refuse("invalid_grant", "the Slack user is in another workspace");

  const db = new D1Db(env.DB);
  // Single use: a jti is remembered until the assertion expires.
  const jtiUntil = new Date((c.exp + SKEW_S) * 1000).toISOString();
  const fresh = await env.DB.prepare("INSERT OR IGNORE INTO mcp_assertion_jtis (issuer, jti, expires_at) VALUES (?, ?, ?)")
    .bind(c.iss, c.jti, jtiUntil).run();
  if (!fresh.meta.changes) return refuse("invalid_grant", "assertion has already been used");

  const token = `imcpu_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  const expiresAt = new Date((nowS + ACCESS_TOKEN_TTL_S) * 1000).toISOString();
  await db.run(
    "INSERT INTO mcp_user_tokens (token_hash, slack_user_id, sub, issuer, expires_at) VALUES (?, ?, ?, ?, ?)",
    [await sha256Hex(token), user.id, c.sub, c.iss, expiresAt],
  );
  // Housekeeping: drop what has expired.
  const now = new Date().toISOString();
  await db.run("DELETE FROM mcp_assertion_jtis WHERE expires_at < ?", [now]);
  await db.run("DELETE FROM mcp_user_tokens WHERE expires_at < ?", [now]);

  await done({ ok: true, slackUserId: user.id, sub: c.sub });
  const body: Record<string, unknown> = { access_token: token, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S };
  if (c.scope) body.scope = c.scope;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" },
  });
}

/**
 * Resolve an access token issued above to the person it was issued for, while
 * it is unexpired AND per-user sign-in is still on with the same pinned issuer:
 * unsetting either setting, or changing the issuer, cuts off tokens already issued.
 */
export async function authenticateUserToken(env: Env, token: string): Promise<{ slackUserId: string; sub: string } | null> {
  const cfg = emaConfig(env);
  if (!cfg || !token.startsWith("imcpu_")) return null;
  const row = await new D1Db(env.DB).get<{ slack_user_id: string; sub: string }>(
    "SELECT slack_user_id, sub FROM mcp_user_tokens WHERE token_hash = ? AND issuer = ? AND expires_at > ?",
    [await sha256Hex(token), cfg.issuer, new Date().toISOString()],
  );
  return row ? { slackUserId: row.slack_user_id, sub: row.sub } : null;
}

/** Shown by /oauth/authorize: there is no interactive sign-in to send anyone to. */
export const INTERACTIVE_SIGN_IN_UNSUPPORTED =
  "Interactive sign-in isn't available on this server. It signs people in only through Claude's " +
  "Enterprise Managed Auth: ask your Claude admin to set up this connector with Enterprise Managed Auth.";

/**
 * GET/POST /oauth/authorize (#588): advertised so Claude's discovery completes,
 * but there is no login here. Always an OAuth error, never a redirect: with no
 * registered redirect URIs, sending the browser to an unchecked redirect_uri
 * would be an open redirect (RFC 6749 4.1.2.1 says show the error instead).
 * Issues nothing.
 */
export function handleAuthorizeRequest(): Response {
  return oauthError("access_denied", INTERACTIVE_SIGN_IN_UNSUPPORTED, 400);
}
