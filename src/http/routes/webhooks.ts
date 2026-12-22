/// <reference types="@cloudflare/workers-types" />
// Inbound alert webhooks. Public to the router: each verifies its own signature
// over the raw body before touching anything. See docs/SPEC_ONCALL.md.
import { verifyAlertSignature } from "../../oncall/alertVerify";
import { ingestAlert } from "../../oncall/alerts";
import { mapZendeskWebhook, verifyZendeskSignature, type ZendeskWebhookBody } from "../../oncall/zendesk";
import { routeNewAlert } from "../../oncall/routing";
import { handleTwilioSms, handleTwilioVoice } from "../../oncall/twilioWebhook";
import { visibleText } from "../../incidents/visibleText";
import { json } from "../respond";
import { isDrillsOnly } from "../../incidents/drillsOnly";
import { open, type Route } from "../router";

export const webhookRoutes: Route[] = [
  // --- On-call alert ingestion (public, HMAC-verified). See docs/SPEC_ONCALL.md §4.
  // Not session-gated — monitoring sources sign the raw body with ONCALL_ALERT_SECRET.
  open("POST", "/api/alerts", async ({ request, env, ctx }) => {
    const raw = await request.text();
    const ok = await verifyAlertSignature(request.headers, raw, env.ONCALL_ALERT_SECRET);
    if (!ok) return json({ error: "bad_signature" }, 401);
    // Drills-only mode (#547): no real alert is taken in, stored or paged.
    if (isDrillsOnly(env)) return json({ error: "drills_only" }, 403);
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    // A title made only of zero-width characters is no title (#517).
    const title = typeof parsed?.title === "string" ? visibleText(parsed.title) : "";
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
    if (isDrillsOnly(env)) return json({ error: "drills_only" }, 403);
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
  // resolving to the same oncall_ack path as the Slack button. Left on in
  // drills-only mode (#547): no real alert can exist there, so these can only
  // acknowledge a drill page, and refusing them would break phone acks of drills.
  open("POST", "/api/twilio/sms", ({ request, env }) => handleTwilioSms(request, env)),
  open("POST", "/api/twilio/voice", ({ request, env }) => handleTwilioVoice(request, env)),
];
