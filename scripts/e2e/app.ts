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

async function signedSlackPost(cfg: E2EConfig, path: string, body: string): Promise<Response> {
  const ts = String(Math.floor(Date.now() / 1000));
  return fetch(`${cfg.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": slackSignature(cfg.signingSecret, ts, body),
    },
    body,
  });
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
  o: { userId: string; channelId: string; command?: string; text: string },
): Promise<Response> {
  const body = new URLSearchParams({
    command: o.command ?? "/incident",
    text: o.text,
    user_id: o.userId,
    channel_id: o.channelId,
    team_id: "",
  }).toString();
  return signedSlackPost(cfg, "/slack/commands", body);
}

export interface PracticeIncident {
  incident: {
    id: string;
    name: string;
    status: string;
    severity: string;
    is_drill?: number;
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

export async function purgeDrills(cfg: E2EConfig): Promise<unknown> {
  const res = await fetch(`${cfg.baseUrl}/api/practice/drills/purge`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.practiceToken}` },
  });
  if (!res.ok) throw new Error(`purge drills: HTTP ${res.status}`);
  return res.json();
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
