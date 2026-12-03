/// <reference types="@cloudflare/workers-types" />
// Slack interactivity endpoint (button clicks). Slack POSTs
// application/x-www-form-urlencoded with a `payload=<json>` field, signed the
// same way as Events API requests. We handle `block_actions` for role claims.
// See ROADMAP.md and docs/ARCHITECTURE.md §4.

import type { Env } from "../env";
import { auditSlack } from "../audit/log";
import { verifySlackRequest } from "./verify";
import { D1Db } from "../status/d1";
import { CLAIM_ACTION_PREFIX, claimRole } from "../roles/service";
import { isIncidentRole } from "../roles/types";
import { CONFIRM_RESOLVE_ACTION, confirmResolve, explainConfirmRefusal, requestResolve } from "../incidents/jointResolve";
import { declareIncident, buildDeclareSlack } from "../incidents/commands";
import {
  CONFIRM_DECLARE_ACTION,
  CONFIRM_RESOLVE_REQUEST_ACTION,
  DISMISS_TRIGGER_ACTION,
  closePrompt,
} from "./confirmTriggers";
import { ACK_ACTION_PREFIX, CREATE_INCIDENT_ACTION_PREFIX, explainRecoveredAlert } from "../oncall/notifier";
import { ackAlert, isRecoveredUnpromoted, promoteAlertToIncident } from "../oncall/escalation";
import { getAlert } from "../oncall/alerts";
import {
  STAKEHOLDER_TOGGLE_ACTION,
  toggleStakeholder,
  DECLARE_ACTION,
  openDeclareModal,
  submitDeclareModal,
} from "../stakeholders/service";
import {
  CONTROL_ACTION_IDS,
  handleControlAction,
  submitControlModal,
} from "../incidents/controls";

interface BlockActionsPayload {
  type?: string;
  user?: { id?: string };
  channel?: { id?: string };
  trigger_id?: string;
  response_url?: string;
  actions?: { action_id?: string; value?: string }[];
  // Present on view_submission payloads; read by submitDeclareModal.
  view?: unknown;
}

/**
 * Handle a Slack interactivity POST. Verifies the signature, acks fast, and
 * applies any role-claim action. Returns 200 on success, 401 on bad signature.
 */
export async function handleSlackInteractivity(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const rawBody = await request.text();
  const verified = await verifySlackRequest(
    request.headers,
    rawBody,
    env.SLACK_SIGNING_SECRET,
  );
  if (!verified.ok) {
    return new Response(JSON.stringify({ error: verified.reason }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  // Body is urlencoded: payload=<json>.
  const params = new URLSearchParams(rawBody);
  const raw = params.get("payload");
  let payload: BlockActionsPayload | null = null;
  if (raw) {
    try {
      payload = JSON.parse(raw) as BlockActionsPayload;
    } catch {
      payload = null;
    }
  }

  if (payload?.type === "view_submission") {
    // Modal submitted. Do the work in the background and ack with an empty 200
    // to close the modal. Try the incident-control modals first (update/status/
    // escalate/severity), then the declare modal.
    ctx.waitUntil(
      (async () => {
        const handled = await submitControlModal(
          env,
          payload as Parameters<typeof submitControlModal>[1],
        );
        if (!handled) {
          await submitDeclareModal(env, payload as Parameters<typeof submitDeclareModal>[1]);
        }
      })(),
    );
    return new Response(null, { status: 200 });
  }

  if (payload?.type === "block_actions") {
    // The "Declare incident" Home-tab button opens a modal. views.open needs
    // the trigger_id promptly, so open it inline (awaited) before we ack.
    const action = payload.actions?.[0];
    if (action?.action_id === DECLARE_ACTION && payload.trigger_id) {
      try {
        await openDeclareModal(env, payload.trigger_id);
      } catch {
        /* non-fatal: the modal simply won't open */
      }
      return new Response(null, { status: 200 });
    }

    // Incident-controls buttons open a modal (views.open needs the trigger_id
    // promptly) or act directly (resolve). Resolve the owning incident from the
    // channel, then handle inline before acking.
    if (action?.action_id && CONTROL_ACTION_IDS.includes(action.action_id) && payload.channel?.id) {
      try {
        const row = await new D1Db(env.DB).get<{ incident_id: string }>(
          "SELECT incident_id FROM incident_channels WHERE channel = ?",
          [payload.channel.id],
        );
        if (row) {
          await handleControlAction(
            env,
            action.action_id,
            row.incident_id,
            payload.channel.id,
            payload.user?.id ?? "unknown",
            payload.trigger_id ?? "",
          );
        }
      } catch {
        /* non-fatal */
      }
      return new Response(null, { status: 200 });
    }

    ctx.waitUntil(applyBlockActions(payload, env));
  }

  // Ack immediately (Slack needs a 200 within 3s; work continues async).
  return new Response(null, { status: 200 });
}

async function applyBlockActions(
  payload: BlockActionsPayload,
  env: Env,
): Promise<void> {
  const userId = payload.user?.id;
  const action = payload.actions?.[0];
  if (!userId || !action?.action_id) return;

  // App Home tab: stakeholder opt-in/opt-out. This has no incident channel, so
  // it MUST be handled before the channel-scoped lookup below.
  if (action.action_id === STAKEHOLDER_TOGGLE_ACTION) {
    const on = action.value !== "off";
    await toggleStakeholder(env, userId, on);
    await auditSlack(env, userId, on ? "stakeholder.opt_in" : "stakeholder.opt_out", { type: "user", id: userId });
    return;
  }

  // On-call alert Ack / Create-incident. Alerts can fire in the fallback channel
  // (not a mapped incident channel), so these are handled BEFORE the channel gate.
  if (action.action_id.startsWith(ACK_ACTION_PREFIX)) {
    const alertId = action.value ?? action.action_id.slice(ACK_ACTION_PREFIX.length);
    await ackAlert(env, alertId, userId);
    await auditSlack(env, userId, "alert.ack", { type: "alert", id: alertId });
    return;
  }
  if (action.action_id.startsWith(CREATE_INCIDENT_ACTION_PREFIX)) {
    const alertId =
      action.value ?? action.action_id.slice(CREATE_INCIDENT_ACTION_PREFIX.length);
    if (isRecoveredUnpromoted(await getAlert(env, alertId))) {
      if (payload.channel?.id) await explainRecoveredAlert(env, payload.channel.id, userId);
      await auditSlack(env, userId, "alert.promote", { type: "alert", id: alertId }, { refused: "recovered" });
      return;
    }
    const promoted = await promoteAlertToIncident(env, alertId, userId);
    await auditSlack(env, userId, "alert.promote", { type: "alert", id: alertId }, {
      incident_id: promoted?.incidentId ?? null,
    });
    return;
  }

  // Confirm / dismiss for a plain "declare …" or "resolve …" message (#200).
  // Declare has no incident channel yet, so it's handled before the gate.
  if (action.action_id === DISMISS_TRIGGER_ACTION) {
    await closePrompt(payload.response_url);
    return;
  }
  if (action.action_id === CONFIRM_DECLARE_ACTION) {
    const name = (action.value ?? "").trim() || "Unnamed incident";
    const { incidentId, duplicate } = await declareIncident(env, name, undefined, undefined, undefined, {
      declaredBy: userId,
      sourceChannel: payload.channel?.id,
      dedupe: true,
    });
    await closePrompt(payload.response_url);
    if (!duplicate) await auditSlack(env, userId, "incident.declare", { type: "incident", id: incidentId }, { via: "message" });
    return;
  }

  const channelId = payload.channel?.id;
  if (!channelId) return;

  // Resolve the incident that owns this channel (shared by the actions below).
  const row = await new D1Db(env.DB).get<{ incident_id: string }>(
    "SELECT incident_id FROM incident_channels WHERE channel = ?",
    [channelId],
  );
  if (!row) return;

  // Role claim.
  if (action.action_id.startsWith(CLAIM_ACTION_PREFIX)) {
    const role = action.value ?? action.action_id.slice(CLAIM_ACTION_PREFIX.length);
    if (!isIncidentRole(role)) return;
    const outcome = await claimRole(env, row.incident_id, channelId, role, userId);
    await auditSlack(env, userId, "incident.role.claim", { type: "incident", id: row.incident_id }, {
      role,
      outcome: outcome.kind,
      previous: outcome.kind === "takeover" ? outcome.previous : null,
    });
    return;
  }

  if (action.action_id === CONFIRM_RESOLVE_REQUEST_ACTION) {
    const req = await requestResolve(env, row.incident_id, channelId, userId, action.value?.trim() || undefined);
    await closePrompt(payload.response_url);
    if (req) {
      await auditSlack(env, userId, "incident.resolve.request", { type: "incident", id: row.incident_id }, { via: "message" });
    } else {
      const { resolvedNotice } = await import("../incidents/openGuard");
      await buildDeclareSlack(env).then((s) => s.postEphemeral(channelId, userId, resolvedNotice(row.incident_id))).catch(() => {});
    }
    return;
  }

  // Joint sign-off: confirm resolve.
  if (action.action_id === CONFIRM_RESOLVE_ACTION) {
    const outcome = await confirmResolve(env, row.incident_id, userId);
    await auditSlack(env, userId, "incident.resolve.confirm", { type: "incident", id: row.incident_id }, {
      ok: outcome.ok,
      reason: outcome.ok ? null : outcome.reason,
    });
    await explainConfirmRefusal(env, channelId, userId, outcome);
    return;
  }
}
