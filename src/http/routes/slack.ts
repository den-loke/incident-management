/// <reference types="@cloudflare/workers-types" />
// Slack's three inbound endpoints. Each verifies Slack's signature itself, over
// the exact raw body, so they are public to the router.
import type { Env } from "../../env";
import { verifySlackRequest } from "../../slack/verify";
import { routeSlackEvent } from "../../slack/eventRouter";
import { handleSlackInteractivity } from "../../slack/interactivity";
import { handleSlackCommand } from "../../slack/commands";
import { auditSlack } from "../../audit/log";
import { ackAlertBySlackMessage } from "../../oncall/escalation";
import { ACCEPT_EMOJI, applyReaction } from "../../incidents/suggestions";
import { json } from "../respond";
import { open, type Route } from "../router";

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

export const slackRoutes: Route[] = [
  open("POST", "/slack/events", ({ request, env, ctx }) => handleSlackEvents(request, env, ctx)),
  open("POST", "/slack/interactivity", ({ request, env, ctx }) => handleSlackInteractivity(request, env, ctx)),
  open("POST", "/slack/commands", ({ request, env, ctx }) => handleSlackCommand(request, env, ctx)),
];
