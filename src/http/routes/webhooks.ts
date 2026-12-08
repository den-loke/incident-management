/// <reference types="@cloudflare/workers-types" />
// Inbound webhooks: Slack, alert sources, Twilio, MCP. Public: each authenticates
// itself (Slack HMAC, alert/Zendesk/Twilio signatures, MCP bearer token).

import { open, type Route } from "../router";
import { json } from "../respond";
import type { Env } from "../../env";
import { verifySlackRequest } from "../../slack/verify";
import { routeSlackEvent } from "../../router";
import { handleSlackInteractivity } from "../../slack/interactivity";
import { handleSlackCommand } from "../../slack/commands";
import { auditSlack } from "../../audit/log";
import { verifyAlertSignature } from "../../oncall/alertVerify";
import { ingestAlert } from "../../oncall/alerts";
import { mapZendeskWebhook, verifyZendeskSignature, type ZendeskWebhookBody } from "../../oncall/zendesk";
import { dispatchMcp, readMcpBearer } from "../../mcp/server";
import { authorizeAgent } from "../../mcp/agentTokens";
import { ackAlertBySlackMessage } from "../../oncall/escalation";
import { routeNewAlert } from "../../oncall/routing";
import { handleTwilioSms, handleTwilioVoice } from "../../oncall/twilioWebhook";
import { ACCEPT_EMOJI, applyReaction } from "../../incidents/suggestions";

async function handleSlackEvents(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // Read the raw body ONCE — signature verification needs the exact bytes.
  const rawBody = await request.text();

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  // Slack Events API URL-verification handshake. Answer it BEFORE signature
  // verification: it is a side-effect-free ownership check Slack sends when you
  // save the Request URL, and gating it on the signing secret creates a
  // chicken-and-egg failure (the URL can't verify until the secret is set, and
  // Slack reports only "didn't respond with the challenge"). Echoing the
  // challenge here is safe — no state is touched.
  if (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { type?: string }).type === "url_verification"
  ) {
    const challenge = (payload as { challenge?: string }).challenge ?? "";
    return json({ challenge });
  }

  // Every real event MUST be signature-verified before it touches any state.
  const result = await verifySlackRequest(
    request.headers,
    rawBody,
    env.SLACK_SIGNING_SECRET,
  );
  if (!result.ok) return json({ error: result.reason }, 401);

  // Ack within 3s; route the event to the right Incident DO asynchronously.
  // Slack retries on non-2xx, so dispatch failures are re-delivered.
  // Intercept reaction_added → emoji accept/reject on a tracked app suggestion.
  const envelope = payload as {
    authorizations?: { user_id?: string }[];
    event?: {
      type?: string;
      user?: string;
      reaction?: string;
      item?: { type?: string; channel?: string; ts?: string };
    };
  };
  const ev = envelope.event;
  if (ev?.type === "reaction_added" && ev.item?.type === "message") {
    const { channel, ts } = ev.item;
    // Ignore our own bot's reactions (it seeds ✅/❌ on its suggestions).
    const ourBotUsers = (envelope.authorizations ?? []).map((a) => a.user_id);
    if (channel && ts && ev.user && ev.reaction && !ourBotUsers.includes(ev.user)) {
      const user = ev.user;
      const reaction = ev.reaction;
      ctx.waitUntil(
        applyReaction(env, channel, ts, reaction, user).then(async (out) => {
          // Not an app suggestion: a ✅ on an on-call page acks its alert.
          if (out.result !== "ignored" || out.reason !== "not_a_suggestion" || !ACCEPT_EMOJI.has(reaction)) return;
          const ack = await ackAlertBySlackMessage(env, ts, user);
          if (ack.result === "acked" && ack.alertId) {
            await auditSlack(env, user, "alert.ack", { type: "alert", id: ack.alertId }, { via: "reaction" });
          }
        }),
      );
    }
    return json({ ok: true });
  }

  ctx.waitUntil(
    routeSlackEvent(payload as Parameters<typeof routeSlackEvent>[0], env),
  );
  return json({ ok: true });
}

export const webhookRoutes: Route[] = [
  open("POST", "/slack/events", async ({ request, env, ctx }) => {
    return handleSlackEvents(request, env, ctx);
  }),

  open("POST", "/slack/interactivity", async ({ request, env, ctx }) => {
    return handleSlackInteractivity(request, env, ctx);
  }),

  open("POST", "/slack/commands", async ({ request, env, ctx }) => {
    return handleSlackCommand(request, env, ctx);
  }),

  // --- On-call alert ingestion (public, HMAC-verified). See docs/SPEC_ONCALL.md §4.
  // Not session-gated — monitoring sources sign the raw body with ONCALL_ALERT_SECRET.
  open("POST", "/api/alerts", async ({ request, env, ctx }) => {
    const raw = await request.text();
    const ok = await verifyAlertSignature(request.headers, raw, env.ONCALL_ALERT_SECRET);
    if (!ok) return json({ error: "bad_signature" }, 401);
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    const title = typeof parsed?.title === "string" ? parsed.title.trim() : "";
    const status = parsed?.status === "resolved" ? "resolved" : "firing";
    if (status === "firing" && !title) return json({ error: "title_required" }, 400);
    const outcome = await ingestAlert(env, {
      title,
      body: typeof parsed?.body === "string" ? parsed.body : undefined,
      severity: typeof parsed?.severity === "string" ? parsed.severity : undefined,
      dedup_key: typeof parsed?.dedup_key === "string" ? parsed.dedup_key : undefined,
      status,
      route: parsed?.route === "external" ? "external" : "internal",
    });
    // A genuinely new firing alert is ROUTED: internal → page on-call; external
    // (upstream/partner) → post a comms notice, don't page. See oncall/routing.ts.
    if (outcome.result === "created") {
      ctx.waitUntil(routeNewAlert(env, outcome.alert));
    }
    return json(outcome, outcome.result === "created" ? 201 : 200);
  }),

  // --- Zendesk webhook receiver: one more alert SOURCE (adapter over the same
  // pipeline). Zendesk trigger webhook POSTs here, signed with a shared secret
  // (X-Signature: sha256=<hex> over the raw body) keyed on ZENDESK_WEBHOOK_SECRET.
  // See docs/DEPLOY.md. Defaults to route:"external" (customer-facing). ---
  open("POST", "/api/alerts/zendesk", async ({ request, env, ctx }) => {
    const raw = await request.text();
    const ok = await verifyZendeskSignature(request.headers, raw, env.ZENDESK_WEBHOOK_SECRET);
    if (!ok) return json({ error: "bad_signature" }, 401);
    let parsed: ZendeskWebhookBody | null = null;
    try {
      parsed = raw ? (JSON.parse(raw) as ZendeskWebhookBody) : null;
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    const mapped = parsed ? mapZendeskWebhook(parsed) : null;
    if (!mapped) return json({ error: "unmappable_payload" }, 400);
    const outcome = await ingestAlert(env, mapped.input);
    if (outcome.result === "created") {
      ctx.waitUntil(routeNewAlert(env, outcome.alert));
    }
    return json(outcome, outcome.result === "created" ? 201 : 200);
  }),

  // --- Inbound Twilio phone-ack webhooks (public, X-Twilio-Signature-verified).
  // See docs/SPEC_ONCALL.md §3a. SMS reply Y/ACK or voice press-1 acks the alert,
  // resolving to the same oncall_ack path as the Slack button.
  open("POST", "/api/twilio/sms", async ({ request, env }) => {
    return handleTwilioSms(request, env);
  }),

  open("POST", "/api/twilio/voice", async ({ request, env }) => {
    return handleTwilioVoice(request, env);
  }),

  // --- MCP-over-HTTP; credentials resolve to a provisioned agent and all
  // requests are attributed to that immutable agent name. ---
  open("POST", "/mcp", async ({ request, env }) => {
    const bearer = readMcpBearer(request.headers);
    const agent = bearer ? await authorizeAgent(env, bearer) : null;
    if (!agent) return json({ error: "unauthorized" }, 401);
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    if (Array.isArray(payload)) {
      // JSON-RPC: an empty batch is itself an Invalid Request.
      if (!payload.length) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400);
      const out = [];
      for (const req of payload) {
        const res = await dispatchMcp(env, req, agent.agent_name);
        if (res) out.push(res);
      }
      return json(out);
    }
    const res = await dispatchMcp(env, payload, agent.agent_name);
    return res ? json(res) : new Response(null, { status: 202 });
  }),

  // Only POST is offered (no server-to-client stream), so every other method is a 405 (#327).
  open("*", "/mcp", () =>
    new Response(JSON.stringify({ error: "method_not_allowed" }), {
      status: 405,
      headers: { Allow: "POST", "content-type": "application/json" },
    }),
  ),
];
