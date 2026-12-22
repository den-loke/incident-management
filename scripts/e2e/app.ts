// Calls into the app under test that Slack's API can't make for us:
// - signed block_actions clicks and slash commands (a user token can't press a
//   button or run a slash command), signed with the app's signing secret exactly
//   as Slack would sign them;
// - the test-only practice API, used to READ incident state for assertions;
// - HMAC-signed on-call alerts.
import { createHmac } from "node:crypto";
import type { E2EConfig } from "./config.ts";

function slackSignature(secret: string, ts: string, body: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
}

async function signedSlackPost(
  cfg: E2EConfig,
  path: string,
  body: string,
  extra: Record<string, string> = {},
  contentType = "application/x-www-form-urlencoded",
): Promise<Response> {
  const ts = String(Math.floor(Date.now() / 1000));
  return fetch(`${cfg.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-slack-request-timestamp": ts,
      "x-slack-signature": slackSignature(cfg.signingSecret, ts, body),
      ...extra,
    },
    body,
  });
}

/**
 * Headers that run one request in drills-only mode on the test Worker (#552).
 * The Worker honours them only on the test env and only with the practice token,
 * so the shared test install stays in normal mode for everyone else.
 */
export function drillsOnlyHeaders(cfg: E2EConfig): Record<string, string> {
  return { "x-practice-drills-only": "1", "x-practice-token": cfg.practiceToken };
}

/** Emulate Slack's app_home_opened event (a person opening the app's Home tab). */
export async function homeOpened(cfg: E2EConfig, userId: string, opts: { drillsOnly?: boolean } = {}): Promise<Response> {
  const body = JSON.stringify({
    type: "event_callback",
    event_id: `EvE2E${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    event: { type: "app_home_opened", user: userId, tab: "home" },
  });
  return signedSlackPost(cfg, "/slack/events", body, opts.drillsOnly ? drillsOnlyHeaders(cfg) : {}, "application/json");
}

export interface HomeCapture {
  blocks: unknown[];
  drills_only: boolean;
  published_at: string;
}

/** The last Home tab the app published for a user (test env only, #552). Null when none yet. */
export async function getHomeView(cfg: E2EConfig, userId: string): Promise<HomeCapture | null> {
  const res = await fetch(`${cfg.baseUrl}/api/practice/home/${encodeURIComponent(userId)}`, {
    headers: { authorization: `Bearer ${cfg.practiceToken}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET practice home ${userId}: HTTP ${res.status}`);
  return (await res.json()) as HomeCapture;
}

/** Declare a drill through the practice API (always a drill, purgeable). */
export async function declareDrill(cfg: E2EConfig, name: string): Promise<{ incidentId: string; channelId: string }> {
  const res = await fetch(`${cfg.baseUrl}/api/practice/incidents`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.practiceToken}`, "content-type": "application/json" },
    body: JSON.stringify({ persona: "incident_commander", name }),
  });
  if (!res.ok) throw new Error(`practice declare: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as { incidentId: string; channelId: string };
}

/** Emulate a button click. No trigger_id, so buttons that open a modal can't be tested this way. */
export async function click(
  cfg: E2EConfig,
  o: { userId: string; channelId: string; messageTs?: string; actionId: string; value?: string },
): Promise<Response> {
  const payload = {
    type: "block_actions",
    user: { id: o.userId },
    channel: { id: o.channelId },
    container: { type: "message", channel_id: o.channelId, message_ts: o.messageTs },
    message: o.messageTs ? { ts: o.messageTs } : undefined,
    actions: [{ action_id: o.actionId, value: o.value, type: "button" }],
  };
  return signedSlackPost(cfg, "/slack/interactivity", new URLSearchParams({ payload: JSON.stringify(payload) }).toString());
}

/** Emulate a slash command. Returns the app's immediate (ephemeral) response. */
export async function slash(
  cfg: E2EConfig,
  o: { userId: string; channelId: string; command?: string; text: string; drillsOnly?: boolean },
): Promise<Response> {
  const body = new URLSearchParams({
    command: o.command ?? "/incident",
    text: o.text,
    user_id: o.userId,
    channel_id: o.channelId,
    team_id: "",
  }).toString();
  return signedSlackPost(cfg, "/slack/commands", body, o.drillsOnly ? drillsOnlyHeaders(cfg) : {});
}

export interface PracticeIncident {
  incident: {
    id: string;
    name: string;
    status: string;
    severity: string;
    is_drill?: number;
    routing_path?: string;
    channel: string | null;
    updates: { body: string; status: string }[];
  };
  messages: { kind: string; text: string }[];
  resolution_request: { requested_by: string } | null;
}

export async function getIncident(cfg: E2EConfig, id: string): Promise<PracticeIncident> {
  const res = await fetch(`${cfg.baseUrl}/api/practice/incidents/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${cfg.practiceToken}` },
  });
  if (!res.ok) throw new Error(`GET practice incident ${id}: HTTP ${res.status}`);
  return (await res.json()) as PracticeIncident;
}

/** Retain selected drills across nightly purges (default 7 days, maximum 30). */
export async function keepDrills(
  cfg: E2EConfig,
  ids: string[],
  days = 7,
): Promise<{ kept: number; keep_until: string; unknown_ids: string[]; non_drill_ids: string[] }> {
  const res = await fetch(`${cfg.baseUrl}/api/practice/drills/keep`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.practiceToken}`, "content-type": "application/json" },
    body: JSON.stringify({ ids, days }),
  });
  if (!res.ok) throw new Error(`keep drills: HTTP ${res.status} ${await res.text()}`);
  return res.json() as ReturnType<typeof keepDrills>;
}

/**
 * Purge drill incidents: all unkept/expired drills, or only `ids` (even if kept).
 * Retries a failed purge:
 * a drill resolved seconds ago may still be getting rows written by post-resolve
 * background work (post-mortem draft, publish suggestion), which can make the
 * first delete fail. The server-side purge is atomic, so a retry is safe.
 */
export async function purgeDrills(cfg: E2EConfig, ids?: string[]): Promise<unknown> {
  let status = 0;
  for (const wait of [0, 5000, 15000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    const res = await fetch(`${cfg.baseUrl}/api/practice/drills/purge`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.practiceToken}`, "content-type": "application/json" },
      body: JSON.stringify(ids ? { ids } : {}),
    });
    if (res.ok) return res.json();
    status = res.status;
    await res.body?.cancel();
  }
  throw new Error(`purge drills: HTTP ${status}`);
}

/** Feed the partner monitor a Statuspage indicator for an e2e- practice partner. */
export async function setPartnerStatus(
  cfg: E2EConfig,
  o: { id: string; name: string; indicator: "none" | "minor" | "major" | "critical"; description?: string },
): Promise<{ result: string }> {
  const res = await fetch(`${cfg.baseUrl}/api/practice/partners/status`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.practiceToken}` },
    body: JSON.stringify(o),
  });
  if (!res.ok) throw new Error(`partner status: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as { result: string };
}

export async function sendAlert(cfg: E2EConfig, alert: Record<string, unknown>): Promise<Response> {
  if (!cfg.alertSecret) throw new Error("ONCALL_ALERT_SECRET is not set");
  const body = JSON.stringify(alert);
  const sig = createHmac("sha256", cfg.alertSecret).update(body).digest("hex");
  return fetch(`${cfg.baseUrl}/api/alerts`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature": `sha256=${sig}` },
    body,
  });
}

/**
 * A dashboard session cookie for a persona, signed with the app's signing secret
 * (the same secret and format the worker uses after Sign in with Slack). Lets the
 * harness call session-gated web APIs as that persona without a browser login.
 */
export function sessionCookie(cfg: E2EConfig, userId: string, teamId: string): string {
  const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const session = { user_id: userId, team_id: teamId, name: `e2e-${userId}`, exp: Math.floor(Date.now() / 1000) + 600 };
  const payload = b64url(Buffer.from(JSON.stringify(session)));
  const sig = b64url(createHmac("sha256", cfg.signingSecret).update(payload).digest());
  return `incident_session=${payload}.${sig}`;
}

/** Call a session-gated web API as a persona. */
export async function webApi(cfg: E2EConfig, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${cfg.baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function sendZendesk(cfg: E2EConfig, webhook: Record<string, unknown>): Promise<Response> {
  const secret = process.env.ZENDESK_WEBHOOK_SECRET;
  if (!secret) throw new Error("ZENDESK_WEBHOOK_SECRET is not set");
  const body = JSON.stringify(webhook);
  const sig = createHmac("sha256", secret).update(body).digest("hex");
  return fetch(`${cfg.baseUrl}/api/alerts/zendesk`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature": `sha256=${sig}` },
    body,
  });
}

export async function mcpCall(cfg: E2EConfig, token: string, method: string, params: Record<string, unknown> = {}): Promise<Response> {
  return fetch(`${cfg.baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
