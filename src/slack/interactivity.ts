/// <reference types="@cloudflare/workers-types" />
// Slack interactivity endpoint (button clicks). Slack POSTs
// application/x-www-form-urlencoded with a `payload=<json>` field, signed the
// same way as Events API requests. We handle `block_actions` for role claims.
// See ROADMAP.md and docs/ARCHITECTURE.md §4.

import { ARCHIVE_ACTION, PAGE_ONCALL_ACTION } from "../incidents/dashboard";
import { slackClientFor } from "../clients/deps";
import { SUGGEST_UPDATE_EDIT_ACTION, SUGGEST_UPDATE_POST_ACTION, postSuggestedUpdate, suggestionForEdit } from "../incidents/updateSuggestion";
import { FORCE_CLOSE_CONFIRM_ACTION, forceCloseIncident } from "../incidents/forceClose";
import { DrillsOnlyError } from "../incidents/drillsOnly";
import type { Env } from "../env";
import { auditSlack } from "../audit/log";
import { ROUTE_ACTION_PREFIX, setRoutingPath } from "../incidents/routing";
import { DASH_MORE_ACTION } from "../incidents/dashboard";
import { isRoutingPath } from "../status/types";
import { fullResponseRequired } from "../status/severityScheme";
import { verifySlackRequest } from "./verify";
import { D1Db } from "../status/d1";
import { CLAIM_ACTION_PREFIX, FULL_AND_TAKE_EL_ACTION, claimRole } from "../roles/service";
import { isIncidentRole } from "../roles/types";
import { CANCEL_RESOLVE_ACTION, CONFIRM_RESOLVE_ACTION, cancelResolveRequest, confirmResolve, explainConfirmRefusal, requestResolve, tellCardNotPosted } from "../incidents/jointResolve";
import { buildDeclareSlack } from "../incidents/commands";
import {
  CONFIRM_RESOLVE_REQUEST_ACTION,
  DISMISS_TRIGGER_ACTION,
  closePrompt,
} from "./confirmTriggers";
import {
  ACK_ACTION_PREFIX,
  ATTACH_ACTION_PREFIX,
  ATTACH_TO_ACTION_PREFIX,
  CREATE_INCIDENT_ACTION_PREFIX,
  explainRecoveredAlert,
  postAttachPicker,
  tellAlertClicker,
} from "../oncall/notifier";
import { attachAlertToIncident, attachRefusalText, listAttachTargets, releaseStranded } from "../oncall/attach";
import { ackAlert, isRecoveredUnpromoted, promoteAlertToIncident } from "../oncall/escalation";
import { getAlert } from "../oncall/alerts";
import {
  STAKEHOLDER_TOGGLE_ACTION,
  toggleStakeholder,
  DECLARE_ACTION,
  openDeclareModal,
  refreshDeclareModal,
  DECLARE_SEV_ACTION,
  declareModalErrors,
  submitDeclareModal,
} from "../stakeholders/service";
import {
  CONTROL_ACTION_IDS,
  SEV_SELECT_ACTION,
  refreshSeverityModal,
  ESCALATE_USER_ACTION,
  refreshEscalateModal,
  handleControlAction,
  controlModalErrors,
  submitControlModal,
} from "../incidents/controls";
import { PM_KEEP_DRAFT_ACTION, PM_PUBLISH_ACTION } from "../postmortem/suggest";
import { applySuggestionButton } from "../incidents/suggestions";
import { SP_PUBLISH_ACTION, SP_SKIP_ACTION } from "../status/statuspageGate";
import { SOAK_EXTEND_ACTION, extendSoak, soakExtendedBlocks, soakSlackDate } from "../incidents/soak";

interface BlockActionsPayload {
  type?: string;
  user?: { id?: string };
  channel?: { id?: string };
  trigger_id?: string;
  response_url?: string;
  actions?: { action_id?: string; value?: string; selected_option?: { value?: string }; selected_user?: string }[];
  // The message the clicked button sits on (block_actions from a message).
  container?: { message_ts?: string };
  message?: { ts?: string };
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
    // A field we can't accept is refused in the ack, which keeps the modal open.
    const errors =
      (await controlModalErrors(payload as Parameters<typeof controlModalErrors>[0])) ??
      declareModalErrors(payload as Parameters<typeof declareModalErrors>[0]);
    if (errors) return Response.json({ response_action: "errors", errors });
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
    // The dashboard card's overflow menu: treat the chosen option as a click on
    // the original button, so every handler below stays unchanged (#219).
    const picked = payload.actions?.[0];
    if (picked?.action_id === DASH_MORE_ACTION && picked.selected_option?.value) {
      const chosen = picked.selected_option.value;
      payload.actions = [
        {
          action_id: chosen,
          // Route options carry their target as the value, as the old button did.
          value: chosen.startsWith(ROUTE_ACTION_PREFIX) ? chosen.slice(ROUTE_ACTION_PREFIX.length) : chosen,
        },
      ];
    }
    // The "Declare incident" Home-tab button opens a modal. views.open needs
    // the trigger_id promptly, so open it inline (awaited) before we ack.
    const action = payload.actions?.[0];
    // A severity pick in the declare modal: show that tier's guide (#582).
    if (action?.action_id === DECLARE_SEV_ACTION) {
      const view = payload.view as { id?: string; hash?: string; private_metadata?: string } | undefined;
      ctx.waitUntil(refreshDeclareModal(env, view, action?.selected_option?.value).catch(() => false));
      return new Response(null, { status: 200 });
    }
    // Page on-call from the card (#641): Slack already asked to confirm. Paging
    // can outlast Slack's 3 seconds, so it runs after the 200.
    if (action?.action_id === PAGE_ONCALL_ACTION && payload.channel?.id && payload.user?.id) {
      const channel = payload.channel.id;
      const userId = payload.user.id;
      ctx.waitUntil(
        (async () => {
          const row = await new D1Db(env.DB).get<{ incident_id: string }>("SELECT incident_id FROM incident_channels WHERE channel = ?", [channel]);
          if (!row) return;
          const { pageOnCallForIncident, onCallPageText } = await import("../incidents/onCallPage");
          const out = await pageOnCallForIncident(env, row.incident_id, userId);
          const { buildRouterSlack } = await import("./eventRouter");
          await buildRouterSlack(env).postEphemeral(channel, userId, onCallPageText(out)).catch(() => {});
        })().catch(() => {}),
      );
      return new Response(null, { status: 200 });
    }
    // Archive from the closed card (#624): Slack already asked to confirm.
    if (action?.action_id === ARCHIVE_ACTION && payload.channel?.id && payload.user?.id) {
      const channel = payload.channel.id;
      const userId = payload.user.id;
      ctx.waitUntil(
        (async () => {
          const row = await new D1Db(env.DB).get<{ incident_id: string }>("SELECT incident_id FROM incident_channels WHERE channel = ?", [channel]);
          if (!row) return;
          const { archiveIncident, archiveSlack } = await import("../incidents/archive");
          const slack = archiveSlack(env);
          // Say so while the channel can still be posted in.
          const ok = await new D1Db(env.DB).get<{ x: number }>(
            "SELECT 1 AS x FROM incidents WHERE id = ? AND status = 'resolved' AND archived_at IS NULL AND (is_drill = 1 OR force_closed_at IS NOT NULL)",
            [row.incident_id],
          );
          if (ok) await slack.postMessage(channel, `:file_cabinet: <@${userId}> archived this channel. The record stays on the incident page.`).catch(() => {});
          const r = await archiveIncident(env, slack, row.incident_id, `slack:${userId}`, "slack");
          if (!r.ok) await slack.postEphemeral(channel, userId, r.message).catch(() => {});
        })().catch(() => {}),
      );
      return new Response(null, { status: 200 });
    }
    // A suggested update (#614). Edit opens the prefilled form, so it needs the
    // trigger_id now; Post update is claimed and posted after the ack.
    if (action?.action_id === SUGGEST_UPDATE_EDIT_ACTION && payload.trigger_id && payload.channel?.id) {
      const ts = payload.container?.message_ts ?? payload.message?.ts ?? "";
      try {
        const sug = await suggestionForEdit(env, payload.channel.id, ts);
        const slack = slackClientFor("controls", env);
        if (sug?.pending) {
          const { updateModalView } = await import("../incidents/controls");
          await slack.viewsOpen(payload.trigger_id, updateModalView(sug.incidentId, { initial: sug.text, suggestion: { channel: payload.channel.id, ts } }));
        } else if (sug && payload.user?.id) {
          await slack.postEphemeral(payload.channel.id, payload.user.id, "That suggestion was already posted.").catch(() => {});
        }
      } catch {
        /* non-fatal: the form simply won't open */
      }
      return new Response(null, { status: 200 });
    }
    if (action?.action_id === SUGGEST_UPDATE_POST_ACTION && payload.channel?.id && payload.user?.id) {
      const channel = payload.channel.id;
      const userId = payload.user.id;
      const ts = payload.container?.message_ts ?? payload.message?.ts ?? "";
      ctx.waitUntil(
        (async () => {
          const slack = slackClientFor("controls", env);
          const out = await postSuggestedUpdate(env, slack, { channel, ts, userId });
          if (out.result === "already") {
            await slack.postEphemeral(channel, userId, "That suggestion was already posted.").catch(() => {});
          }
        })().catch(() => {}),
      );
      return new Response(null, { status: 200 });
    }
    // The same in the Change severity modal (#612).
    // Escalate form: a person picked, say whether they have a phone on file (#641).
    if (action?.action_id === ESCALATE_USER_ACTION && payload.view) {
      const view = payload.view;
      ctx.waitUntil(refreshEscalateModal(env, view, action?.selected_user).catch(() => false));
      return new Response(null, { status: 200 });
    }
    if (action?.action_id === SEV_SELECT_ACTION) {
      const view = payload.view as { id?: string; hash?: string; private_metadata?: string } | undefined;
      ctx.waitUntil(refreshSeverityModal(env, view, action?.selected_option?.value).catch(() => false));
      return new Response(null, { status: 200 });
    }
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
            payload.response_url,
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
    // Audit only a real ack: an ignored one (already acked, recovered) changed nothing (#533).
    const out = await ackAlert(env, alertId, userId);
    if (out.result === "acked") await auditSlack(env, userId, "alert.ack", { type: "alert", id: alertId });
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
    let promoted: Awaited<ReturnType<typeof promoteAlertToIncident>>;
    try {
      promoted = await promoteAlertToIncident(env, alertId, userId);
    } catch (e) {
      // Drills-only mode (#547): an alert from before the flag can't become a real incident.
      if (!(e instanceof DrillsOnlyError)) throw e;
      if (payload.channel?.id) {
        await buildDeclareSlack(env).then((s) => s.postEphemeral(payload.channel!.id!, userId, e.message)).catch(() => {});
      }
      return;
    }
    await auditSlack(env, userId, "alert.promote", { type: "alert", id: alertId }, {
      incident_id: promoted?.incidentId ?? null,
    });
    return;
  }

  // "Add to open incident" on an alert page: show the open incidents to pick from (#227).
  if (action.action_id.startsWith(ATTACH_ACTION_PREFIX)) {
    const alertId = action.value ?? action.action_id.slice(ATTACH_ACTION_PREFIX.length);
    const channel = payload.channel?.id;
    if (!channel) return;
    await releaseStranded(env, alertId); // its incident is resolved: offer the pick again (#535)
    const alert = await getAlert(env, alertId);
    if (!alert) return;
    if (alert.incident_id) {
      await tellAlertClicker(env, channel, userId, attachRefusalText("already_linked", alert.incident_id));
      return;
    }
    if (alert.status === "resolved") {
      await explainRecoveredAlert(env, channel, userId);
      return;
    }
    const { incidents, more } = await listAttachTargets(env);
    if (incidents.length === 0) {
      await tellAlertClicker(env, channel, userId, "There is no open incident to add this alert to. Use Create incident instead.");
      return;
    }
    await postAttachPicker(env, channel, userId, alert, incidents, more);
    return;
  }
  // A pick from that list: link the alert to the chosen incident.
  if (action.action_id.startsWith(ATTACH_TO_ACTION_PREFIX)) {
    const rest = action.action_id.slice(ATTACH_TO_ACTION_PREFIX.length);
    const sep = rest.indexOf(":");
    const alertId = sep === -1 ? rest : rest.slice(0, sep);
    const incidentId = action.value ?? (sep === -1 ? "" : rest.slice(sep + 1));
    if (!alertId || !incidentId) return;
    const out = await attachAlertToIncident(env, alertId, incidentId, userId);
    await auditSlack(env, userId, "alert.attach", { type: "alert", id: alertId }, {
      incident_id: out.result === "attached" ? out.incidentId : incidentId,
      ...(out.result === "refused" ? { refused: out.reason } : {}),
    });
    await closePrompt(payload.response_url);
    if (out.result === "refused" && payload.channel?.id) {
      await tellAlertClicker(env, payload.channel.id, userId, attachRefusalText(out.reason, out.incidentId));
    }
    return;
  }

  // Dismiss the "Resolve this incident?" prompt (#200).
  if (action.action_id === DISMISS_TRIGGER_ACTION) {
    await closePrompt(payload.response_url);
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
    // Claiming a role answers an escalation too (#279).
    const { acknowledgeEscalation } = await import("../incidents/escalate");
    const { buildRouterSlack } = await import("./eventRouter");
    await acknowledgeEscalation(env, buildRouterSlack(env), row.incident_id, channelId, userId).catch(() => false);
    return;
  }

  // Force close confirmed (#557): the prompt showed the warning; this click acts.
  if (action.action_id === FORCE_CLOSE_CONFIRM_ACTION) {
    let req: { incident?: string; reason?: string; note?: string } = {};
    try {
      req = JSON.parse(action.value ?? "{}");
    } catch {
      /* malformed: treated as no reason below */
    }
    await closePrompt(payload.response_url);
    // The prompt belongs to this channel's incident; a stale one for another is ignored.
    if (req.incident && req.incident !== row.incident_id) return;
    const out = await forceCloseIncident(env, row.incident_id, { actor: `slack:${userId}`, source: "slack" }, req.reason, req.note);
    if (out.result !== "closed") {
      const { resolvedNotice } = await import("../incidents/openGuard");
      const msg = out.result === "resolved" || out.result === "not_found"
        ? resolvedNotice(row.incident_id)
        : `Not force closed. ${out.message}`;
      await buildDeclareSlack(env).then((s) => s.postEphemeral(channelId, userId, msg)).catch(() => {});
    }
    return;
  }

  if (action.action_id === CONFIRM_RESOLVE_REQUEST_ACTION) {
    const req = await requestResolve(env, row.incident_id, channelId, userId, action.value?.trim() || undefined);
    await closePrompt(payload.response_url);
    if (req) {
      await auditSlack(env, userId, "incident.resolve.request", { type: "incident", id: row.incident_id }, { via: "message" });
      if (!req.card_posted) await tellCardNotPosted(env, channelId, userId, payload.response_url);
    } else {
      const { resolvedNotice } = await import("../incidents/openGuard");
      await buildDeclareSlack(env).then((s) => s.postEphemeral(channelId, userId, resolvedNotice(row.incident_id))).catch(() => {});
    }
    return;
  }

  // Post-mortem publish prompt: Publish / Keep as draft. Anyone in the
  // incident channel may decide, as with the ✅/❌ reactions this replaces.
  if (action.action_id === PM_PUBLISH_ACTION || action.action_id === PM_KEEP_DRAFT_ACTION) {
    const ts = payload.container?.message_ts ?? payload.message?.ts;
    if (!ts) return;
    await applySuggestionButton(env, channelId, ts, "publish_postmortem", action.action_id === PM_PUBLISH_ACTION, userId);
    return;
  }

  // Statuspage proposal: Publish to Statuspage / Skip (the customer-facing gate).
  if (action.action_id === SP_PUBLISH_ACTION || action.action_id === SP_SKIP_ACTION) {
    const ts = payload.container?.message_ts ?? payload.message?.ts;
    if (!ts) return;
    await applySuggestionButton(env, channelId, ts, "statuspage_update", action.action_id === SP_PUBLISH_ACTION, userId);
    return;
  }

  // Soak-ended prompt: watch for another 24 hours (#280).
  if (action.action_id === SOAK_EXTEND_ACTION) {
    const outcome = await extendSoak(env, row.incident_id);
    await auditSlack(env, userId, "incident.soak_extend", { type: "incident", id: row.incident_id }, {
      ok: outcome.ok,
      until: outcome.ok ? outcome.until : null,
    });
    const slack = await buildDeclareSlack(env);
    const promptTs = payload.container?.message_ts ?? payload.message?.ts;
    if (outcome.ok) {
      // Answered: rewrite the prompt without its buttons, as the resolve cards are (#333).
      if (promptTs) {
        await slack
          .updateMessage(channelId, promptTs, `Soak extended by <@${userId}>`, soakExtendedBlocks(userId, outcome.until))
          .catch(() => {});
      }
      await slack
        .postMessage(
          channelId,
          `:eyes: <@${userId}> extended the soak. Monitoring until ${soakSlackDate(outcome.until)}; update reminders stay paused until then.`,
        )
        .catch(() => {});
      const { refreshDashboard } = await import("../incidents/dashboard");
      await refreshDashboard(env, row.incident_id);
    } else {
      const msg =
        outcome.reason === "no_ended_soak"
          ? outcome.until && Date.parse(outcome.until) > Date.now()
            ? `The soak on ${row.incident_id} is already extended: monitoring until ${soakSlackDate(outcome.until)}.`
            : `${row.incident_id} has no ended soak, so there is no soak to extend.`
          : `${row.incident_id} isn't at Monitoring any more, so there is no soak to extend.`;
      await slack.postEphemeral(channelId, userId, msg).catch(() => {});
    }
    return;
  }

  // Joint sign-off: cancel the pending resolve request (anyone, as ❌ was).
  if (action.action_id === CANCEL_RESOLVE_ACTION) {
    const cancelled = await cancelResolveRequest(env, row.incident_id, { by: userId }, { cardTs: payload.container?.message_ts ?? payload.message?.ts });
    await auditSlack(env, userId, "incident.resolve.cancel", { type: "incident", id: row.incident_id }, {
      ok: cancelled,
      via: "button",
    });
    if (!cancelled) await explainConfirmRefusal(env, channelId, userId, { ok: false, reason: "no_request" });
    return;
  }

  // Dashboard "Change response" (#202, #366).
  if (action.action_id.startsWith(ROUTE_ACTION_PREFIX)) {
    const to = action.value ?? action.action_id.slice(ROUTE_ACTION_PREFIX.length);
    if (!isRoutingPath(to)) return;
    const outcome = await setRoutingPath(env, row.incident_id, to, userId);
    if (outcome === "changed") {
      await auditSlack(env, userId, "incident.route.set", { type: "incident", id: row.incident_id }, { routing_path: to, via: "button" });
    } else if (outcome === "full_required") {
      await buildDeclareSlack(env).then((s) => s.postEphemeral(channelId, userId, fullResponseRequired())).catch(() => {});
    }
    return;
  }

  // Refused Engineering Lead claim → "Switch to Full response and take Engineering Lead" (#366).
  if (action.action_id === FULL_AND_TAKE_EL_ACTION) {
    const outcome = await setRoutingPath(env, row.incident_id, "internal", userId);
    if (outcome === "changed") {
      await auditSlack(env, userId, "incident.route.set", { type: "incident", id: row.incident_id }, { routing_path: "internal", via: "claim" });
    }
    if (outcome === "changed" || outcome === "unchanged") {
      const claim = await claimRole(env, row.incident_id, channelId, "engineering_lead", userId);
      await auditSlack(env, userId, "incident.role.claim", { type: "incident", id: row.incident_id }, { role: "engineering_lead", outcome: claim.kind });
    }
    return;
  }

  // Joint sign-off: confirm resolve.
  if (action.action_id === CONFIRM_RESOLVE_ACTION) {
    const outcome = await confirmResolve(env, row.incident_id, userId, { cardTs: payload.container?.message_ts ?? payload.message?.ts });
    await auditSlack(env, userId, "incident.resolve.confirm", { type: "incident", id: row.incident_id }, {
      ok: outcome.ok,
      reason: outcome.ok ? null : outcome.reason,
    });
    await explainConfirmRefusal(env, channelId, userId, outcome);
    return;
  }
}
