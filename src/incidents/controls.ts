/// <reference types="@cloudflare/workers-types" />
// Incident controls panel — every incident action as a Slack button/modal, so
// slash commands are OPTIONAL rather than the primary interface. Posted to the
// incident channel on declare, alongside the roles panel. Requested 2026-09-03.
//
// Text-entry actions (update, escalate) open a modal (views.open) — the same
// view_submission pattern the declare modal uses — so nothing needs typing in
// channel. Every action routes through the SHARED command functions
// (postIncidentUpdate / setSeverity / requestResolve), so Slack buttons, slash
// commands, and the web UI all drive one path. One fixed button set — not a
// configurable action builder.

import { FORCE_CLOSE_METRICS_WARNING, FORCE_CLOSE_REASONS, forceCloseIncident, forceClosePrecheck } from "./forceClose";
import { slackSeverityPicker } from "../status/severityDefinitions";
import type { Env } from "../env";
import { auditSlack } from "../audit/log";
import { D1Db } from "../status/d1";
import type { SlackClient } from "../clients/slack";
import { postIncidentUpdate } from "./commands";
import { defuseUpdateMarkup } from "../slack/escape";
import { visibleText } from "./visibleText";
import { requestResolve, tellCardNotPosted } from "./jointResolve";
import { setSeverity } from "./severity";
import {
  INCIDENT_SEVERITIES,
  type IncidentSeverity,
  type IncidentStatus,
  SEVERITY_LABEL,
  isIncidentSeverity,
} from "../status/types";
import { setClientOverride, slackClientFor } from "../clients/deps";

// Test/bypass seam mirroring the roles/stakeholder services.
export function __setControlsSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("controls", f);
}
function buildSlack(env: Env): SlackClient {
  return slackClientFor("controls", env);
}

// --- Button action_ids (block_actions) ---
export const CONTROL_UPDATE_ACTION = "inc_ctl_update";
export const CONTROL_STATUS_ACTION = "inc_ctl_status";
export const CONTROL_ESCALATE_ACTION = "inc_ctl_escalate";
export const CONTROL_RESOLVE_ACTION = "inc_ctl_resolve";
export const CONTROL_SEVERITY_ACTION = "inc_ctl_severity";
/** Force close (#557): one person closes an accidental incident. Lives in the card's More menu. */
export const CONTROL_FORCE_CLOSE_ACTION = "inc_ctl_force_close";

export const CONTROL_ACTION_IDS = [
  CONTROL_FORCE_CLOSE_ACTION,
  CONTROL_UPDATE_ACTION,
  CONTROL_STATUS_ACTION,
  CONTROL_ESCALATE_ACTION,
  CONTROL_RESOLVE_ACTION,
  CONTROL_SEVERITY_ACTION,
];

// --- Modal callback_ids (view_submission) ---
export const UPDATE_MODAL_CALLBACK = "inc_update_modal";
export const STATUS_MODAL_CALLBACK = "inc_status_modal";
export const ESCALATE_MODAL_CALLBACK = "inc_escalate_modal";
export const SEVERITY_MODAL_CALLBACK = "inc_severity_modal";
export const FORCE_CLOSE_MODAL_CALLBACK = "inc_force_close_modal";

export const CONTROL_MODAL_CALLBACKS = [
  UPDATE_MODAL_CALLBACK,
  STATUS_MODAL_CALLBACK,
  ESCALATE_MODAL_CALLBACK,
  SEVERITY_MODAL_CALLBACK,
  FORCE_CLOSE_MODAL_CALLBACK,
];

// Settable lifecycle statuses (resolved is intentionally EXCLUDED — that's the
// two-person joint-resolve flow, surfaced via the Request resolve button).
const SETTABLE_STATUSES: Exclude<IncidentStatus, "resolved">[] = [
  "investigating",
  "identified",
  "monitoring",
];
const STATUS_LABEL: Record<Exclude<IncidentStatus, "resolved">, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
};

/** The controls panel Block Kit. `channelId` is carried in each button value so
 * the interactivity handler can resolve the incident without a channel lookup. */
export function controlsBlocks(): unknown[] {
  const btn = (text: string, action_id: string, style?: "primary" | "danger") => ({
    type: "button",
    text: { type: "plain_text", text },
    action_id,
    ...(style ? { style } : {}),
  });
  return [
    { type: "section", text: { type: "mrkdwn", text: "*Incident controls*" } },
    {
      type: "actions",
      elements: [
        btn("Post update", CONTROL_UPDATE_ACTION),
        btn("Change status", CONTROL_STATUS_ACTION),
        btn("Escalate", CONTROL_ESCALATE_ACTION),
        btn("Change severity", CONTROL_SEVERITY_ACTION),
        btn("Request resolve", CONTROL_RESOLVE_ACTION, "danger"),
      ],
    },
  ];
}

/** Post the controls panel to an incident channel (best-effort). */
export async function postControlsPanel(env: Env, channelId: string): Promise<void> {
  await buildSlack(env).postBlocks(
    channelId,
    "Incident controls: post update · change status · escalate · change severity · request resolve",
    controlsBlocks(),
  );
}

// --- Modal views. Each carries the incident id in private_metadata so the
// submission handler needs no channel lookup. ---

function textInput(blockId: string, actionId: string, label: string, placeholder: string, multiline = true) {
  return {
    type: "input",
    block_id: blockId,
    label: { type: "plain_text", text: label },
    element: {
      type: "plain_text_input",
      action_id: actionId,
      multiline,
      placeholder: { type: "plain_text", text: placeholder },
    },
  };
}

const UPDATE_BODY_BLOCK = "u_body_b";
const UPDATE_BODY_ACTION = "u_body_a";
const STATUS_SELECT_BLOCK = "s_sel_b";
const STATUS_SELECT_ACTION = "s_sel_a";
const STATUS_NOTE_BLOCK = "s_note_b";
const STATUS_NOTE_ACTION = "s_note_a";
const ESCALATE_USER_BLOCK = "e_user_b";
export const ESCALATE_USER_ACTION = "e_user_a";
const ESCALATE_MSG_BLOCK = "e_msg_b";
const ESCALATE_MSG_ACTION = "e_msg_a";
const SEV_SELECT_BLOCK = "v_sel_b";
export const SEV_SELECT_ACTION = "v_sel_a";
const RESOLVE_NOTE_BLOCK = "r_note_b";
const RESOLVE_NOTE_ACTION = "r_note_a";

function modal(callbackId: string, title: string, submit: string, incidentId: string, blocks: unknown[]) {
  return {
    type: "modal",
    callback_id: callbackId,
    private_metadata: incidentId,
    title: { type: "plain_text", text: title },
    submit: { type: "plain_text", text: submit },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
}

/**
 * The Post update form. From a suggested update's Edit button (#614) it comes
 * filled in, and the suggestion (channel and ts) rides in private_metadata
 * after the incident id, so posting settles it and its button can't post too.
 */
export function updateModalView(incidentId: string, opts: { initial?: string; suggestion?: { channel: string; ts: string } } = {}): unknown {
  const input = textInput(UPDATE_BODY_BLOCK, UPDATE_BODY_ACTION, "What changed?", "Rolled back the deploy…") as {
    element: Record<string, unknown>;
  };
  if (opts.initial) input.element.initial_value = opts.initial;
  const meta = opts.suggestion ? `${incidentId}|${opts.suggestion.channel}|${opts.suggestion.ts}` : incidentId;
  return modal(UPDATE_MODAL_CALLBACK, "Post update", "Post", meta, [input]);
}

export function statusModalView(incidentId: string): unknown {
  return modal(STATUS_MODAL_CALLBACK, "Change status", "Update", incidentId, [
    {
      type: "input",
      block_id: STATUS_SELECT_BLOCK,
      label: { type: "plain_text", text: "Status" },
      // Radio buttons: all three visible at once (#584). Nothing is preselected,
      // so the input stays required and a no-change submit can't happen by accident.
      element: {
        type: "radio_buttons",
        action_id: STATUS_SELECT_ACTION,
        options: SETTABLE_STATUSES.map((s) => ({
          text: { type: "plain_text", text: STATUS_LABEL[s] },
          value: s,
        })),
      },
    },
    { ...textInput(STATUS_NOTE_BLOCK, STATUS_NOTE_ACTION, "Note (optional)", "Optional detail…"), optional: true },
  ]);
}

/** The Escalate form's "Also text and call them" tick box (#641). */
export const ESCALATE_PHONE_BLOCK = "esc_phone_b";
export const ESCALATE_PHONE_ACTION = "esc_phone_a";

/**
 * The Escalate form. Picking a person rebuilds it (refreshEscalateModal) to say
 * whether they have a phone number on file for the text-and-call tick box,
 * which is off by default so a quiet Slack message is still the default.
 */
export function escalateModalView(incidentId: string, picked?: { user: string; hasPhone: boolean }): unknown {
  return modal(ESCALATE_MODAL_CALLBACK, "Escalate", "Page", incidentId, [
    {
      type: "input",
      block_id: ESCALATE_USER_BLOCK,
      dispatch_action: true,
      label: { type: "plain_text", text: "Who to page" },
      element: { type: "users_select", action_id: ESCALATE_USER_ACTION, ...(picked ? { initial_user: picked.user } : {}) },
    },
    { ...textInput(ESCALATE_MSG_BLOCK, ESCALATE_MSG_ACTION, "Message (optional)", "Need eyes on the DB…"), optional: true },
    {
      type: "input",
      block_id: ESCALATE_PHONE_BLOCK,
      optional: true,
      label: { type: "plain_text", text: "Wake them up" },
      element: {
        type: "checkboxes",
        action_id: ESCALATE_PHONE_ACTION,
        options: [
          {
            text: { type: "plain_text", text: "Also text and call them" },
            description: { type: "plain_text", text: "Left off, they get a Slack message only." },
            value: "phone",
          },
        ],
      },
    },
    ...(picked
      ? [{
          type: "context",
          elements: [{
            type: "mrkdwn",
            text: picked.hasPhone
              ? `<@${picked.user}> has a phone number on file.`
              : `:warning: <@${picked.user}> has no phone number on file, so only the Slack message will go.`,
          }],
        }]
      : []),
  ]);
}

/** Rebuild the Escalate form for the person just picked (#641). */
export async function refreshEscalateModal(
  env: Env,
  view: { id?: string; hash?: string; private_metadata?: string } | undefined,
  user: string | undefined,
): Promise<boolean> {
  const incidentId = view?.private_metadata ?? "";
  if (!view?.id || !incidentId || !user) return false;
  const slack = buildSlack(env);
  if (!slack.viewsUpdate) return false;
  const { phoneOnFile } = await import("./escalate");
  const { isDrillIncident } = await import("./drills");
  const hasPhone = !!(await phoneOnFile(env, user, await isDrillIncident(env, incidentId)).catch(() => null));
  await slack.viewsUpdate(view.id, escalateModalView(incidentId, { user, hasPhone }), view.hash);
  return true;
}

export const SEV_GUIDE_BLOCK = "sev_guide_b";

/**
 * Change severity (#612): the current severity on top, then the shared picker
 * (radio buttons, one short line each, and the selected tier's guide). Nothing
 * is preselected, so the input stays required; a pick rebuilds the modal with
 * that tier's guide (refreshSeverityModal).
 */
export function severityModalView(incidentId: string, current?: IncidentSeverity | null, selected?: IncidentSeverity | null): unknown {
  return modal(SEVERITY_MODAL_CALLBACK, "Change severity", "Set", incidentId, [
    ...(current
      ? [{ type: "context", elements: [{ type: "mrkdwn", text: `Currently *${SEVERITY_LABEL[current]}*.` }] }]
      : []),
    ...slackSeverityPicker({ blockId: SEV_SELECT_BLOCK, actionId: SEV_SELECT_ACTION, guideBlockId: SEV_GUIDE_BLOCK, selected, label: "New severity" }),
  ]);
}

/** A severity pick in the open Change severity modal (#612): rebuild it with that tier's guide. */
export async function refreshSeverityModal(
  env: Env,
  view: { id?: string; hash?: string; private_metadata?: string } | undefined,
  picked: string | undefined,
): Promise<boolean> {
  const incidentId = view?.private_metadata ?? "";
  if (!view?.id || !incidentId || !picked || !isIncidentSeverity(picked)) return false;
  const slack = buildSlack(env);
  if (!slack.viewsUpdate) return false;
  const row = await new D1Db(env.DB).get<{ severity: IncidentSeverity }>("SELECT severity FROM incidents WHERE id = ?", [incidentId]);
  await slack.viewsUpdate(view.id, severityModalView(incidentId, row?.severity ?? null, picked), view.hash);
  return true;
}

const FC_REASON_BLOCK = "fc_reason_b";
const FC_REASON_ACTION = "fc_reason_a";
const FC_NOTE_BLOCK = "fc_note_b";
const FC_NOTE_ACTION = "fc_note_a";

/** The force-close modal (#557): a reason, optional details, and what it means. */
export function forceCloseModalView(incidentId: string, drill: boolean): unknown {
  return modal(FORCE_CLOSE_MODAL_CALLBACK, "Force close", "Force close", incidentId, [
    {
      type: "input",
      block_id: FC_REASON_BLOCK,
      label: { type: "plain_text", text: "Reason" },
      element: {
        type: "static_select",
        action_id: FC_REASON_ACTION,
        options: FORCE_CLOSE_REASONS.map((r) => ({ text: { type: "plain_text", text: r.label }, value: r.key })),
      },
    },
    {
      ...textInput(FC_NOTE_BLOCK, FC_NOTE_ACTION, "Details", "Duplicate of INC-12 / what happened", false),
      optional: true,
      hint: { type: "plain_text", text: "Needed for Other, and for Duplicate (which INC-n it repeats)." },
    },
    {
      type: "context",
      elements: [{
        type: "mrkdwn",
        text: `${drill ? "" : `:warning: ${FORCE_CLOSE_METRICS_WARNING} `}No second person confirms it, there's no post-mortem, and it can't be undone: if it turns out to be real, declare a new incident.`,
      }],
    },
  ]);
}

// --- block_actions dispatch: open the right modal (or act for resolve). ---

/**
 * Handle a controls-panel button press. `incidentId` and `channelId` are the
 * incident owning the panel's channel (resolved by the interactivity handler).
 * Returns true if this was a controls action. Resolve acts directly (its own
 * two-person flow); the rest open a modal via the trigger_id.
 */
export async function handleControlAction(
  env: Env,
  actionId: string,
  incidentId: string,
  channelId: string,
  userId: string,
  triggerId: string,
  responseUrl?: string,
): Promise<boolean> {
  const slack = buildSlack(env);
  switch (actionId) {
    case CONTROL_UPDATE_ACTION:
      await slack.viewsOpen(triggerId, updateModalView(incidentId));
      return true;
    case CONTROL_STATUS_ACTION:
      await slack.viewsOpen(triggerId, statusModalView(incidentId));
      return true;
    case CONTROL_ESCALATE_ACTION:
      await slack.viewsOpen(triggerId, escalateModalView(incidentId));
      return true;
    case CONTROL_SEVERITY_ACTION: {
      const row = await new D1Db(env.DB).get<{ severity: IncidentSeverity }>("SELECT severity FROM incidents WHERE id = ?", [incidentId]);
      await slack.viewsOpen(triggerId, severityModalView(incidentId, row?.severity ?? null));
      return true;
    }
    case CONTROL_FORCE_CLOSE_ACTION: {
      // Check what can be checked before the modal: resolved, or above the
      // lowest severity (lower it first, #557). The reason comes from the modal.
      const pre = await forceClosePrecheck(env, incidentId, "accidental");
      if (!pre.ok) {
        if (pre.outcome.result === "resolved") await tellResolved(env, incidentId, userId);
        else if (pre.outcome.result === "not_lowest") await slack.postEphemeral(channelId, userId, pre.outcome.message).catch(() => {});
        return true;
      }
      await slack.viewsOpen(triggerId, forceCloseModalView(incidentId, pre.drill));
      return true;
    }
    case CONTROL_RESOLVE_ACTION: {
      // Request resolution directly (joint sign-off: a different person confirms).
      const req = await requestResolve(env, incidentId, channelId, userId, undefined);
      if (!req) {
        await tellResolved(env, incidentId, userId);
        return true;
      }
      await auditSlack(env, userId, "incident.resolve.request", { type: "incident", id: incidentId });
      if (!req.card_posted) await tellCardNotPosted(env, channelId, userId, responseUrl);
      return true;
    }
    default:
      return false;
  }
}

// --- view_submission dispatch ---

interface ViewSubmission {
  user?: { id?: string };
  view?: {
    callback_id?: string;
    private_metadata?: string;
    state?: {
      values?: Record<
        string,
        Record<
          string,
          { value?: string; selected_option?: { value?: string }; selected_user?: string; selected_options?: { value?: string }[] }
        >
      >;
    };
  };
}

function val(sub: ViewSubmission, block: string, action: string) {
  return sub.view?.state?.values?.[block]?.[action];
}

/**
 * What is wrong with a submitted controls modal, as Slack's block_id → message
 * map, or undefined when it can go ahead. Answered in the ack itself, so the
 * modal stays open with the note still in it (#544). No I/O: Slack waits on it.
 */
export async function controlModalErrors(sub: ViewSubmission): Promise<Record<string, string> | undefined> {
  if (sub.view?.callback_id !== STATUS_MODAL_CALLBACK) return undefined;
  if (val(sub, STATUS_SELECT_BLOCK, STATUS_SELECT_ACTION)?.selected_option?.value !== "monitoring") return undefined;
  const { isUnreadableSoak, SOAK_UNREADABLE_TEXT } = await import("./soak");
  const note = visibleText(val(sub, STATUS_NOTE_BLOCK, STATUS_NOTE_ACTION)?.value);
  // Modal errors are plain text, so no backticks.
  return isUnreadableSoak(note) ? { [STATUS_NOTE_BLOCK]: SOAK_UNREADABLE_TEXT.replaceAll("`", "") } : undefined;
}

/**
 * Handle a controls modal submission. Returns true if it was one of ours.
 * All work routes through the shared command functions (parity with slash/web).
 */
export async function submitControlModal(env: Env, sub: ViewSubmission): Promise<boolean> {
  const cb = sub.view?.callback_id;
  // The update form opened from a suggestion carries "<incident>|<channel>|<ts>" (#614).
  const [incidentId = "", sugChannel, sugTs] = (sub.view?.private_metadata ?? "").split("|");
  if (!incidentId || !cb) return false;
  const userId = sub.user?.id ?? "unknown";

  switch (cb) {
    case UPDATE_MODAL_CALLBACK: {
      // Zero-width characters alone are not an update (#483).
      const body = defuseUpdateMarkup(visibleText(val(sub, UPDATE_BODY_BLOCK, UPDATE_BODY_ACTION)?.value));
      if (body) {
        const { claimEditedSuggestion, settleEditedSuggestion, tellAlreadyPosted } = await import("./updateSuggestion");
        const offer = sugChannel && sugTs ? { channel: sugChannel, ts: sugTs, userId, incidentId } : null;
        // Claimed before posting: someone may have pressed Post update while the form was open (#724).
        if (offer && !(await claimEditedSuggestion(env, offer.channel, offer.ts, userId))) {
          await tellAlreadyPosted(buildSlack(env), offer.channel, userId, body);
          return true;
        }
        if (!(await postIncidentUpdate(env, incidentId, `<@${userId}>: ${body}`))) {
          if (offer) await settleEditedSuggestion(buildSlack(env), { ...offer, posted: false });
          await tellResolved(env, incidentId, userId);
          return true;
        }
        await auditSlack(env, userId, "incident.update.post", { type: "incident", id: incidentId }, { status: null, ...(offer ? { via: "suggestion_edit" } : {}) });
        if (offer) await settleEditedSuggestion(buildSlack(env), { ...offer, posted: true });
      }
      return true;
    }
    case STATUS_MODAL_CALLBACK: {
      const status = val(sub, STATUS_SELECT_BLOCK, STATUS_SELECT_ACTION)?.selected_option?.value as
        | IncidentStatus
        | undefined;
      const note = defuseUpdateMarkup(visibleText(val(sub, STATUS_NOTE_BLOCK, STATUS_NOTE_ACTION)?.value));
      if (status && SETTABLE_STATUSES.includes(status as Exclude<IncidentStatus, "resolved">)) {
        // "until 24h: fix deployed" starts a soak, as in the slash command (#544).
        // A time we can't read never gets here: controlModalErrors refused it.
        const { parseSoakNote } = await import("./soak");
        const soak = status === "monitoring" ? parseSoakNote(note) : undefined;
        const body = (soak ? soak.rest : note) || `Status set to *${status}* by <@${userId}>.`;
        if (!(await postIncidentUpdate(env, incidentId, body, status, { by: `<@${userId}>`, soakMs: soak?.durationMs }))) {
          await tellResolved(env, incidentId, userId);
          return true;
        }
        await auditSlack(env, userId, "incident.update.post", { type: "incident", id: incidentId }, {
          status,
          ...(soak ? { soak_ms: soak.durationMs } : {}),
        });
      }
      return true;
    }
    case ESCALATE_MODAL_CALLBACK: {
      const target = val(sub, ESCALATE_USER_BLOCK, ESCALATE_USER_ACTION)?.selected_user;
      const msg = val(sub, ESCALATE_MSG_BLOCK, ESCALATE_MSG_ACTION)?.value?.trim();
      const phone = (val(sub, ESCALATE_PHONE_BLOCK, ESCALATE_PHONE_ACTION)?.selected_options ?? []).some((o: { value?: string }) => o.value === "phone");
      if (target) {
        // The modal may have been opened before the resolve (#540).
        const { isIncidentResolved } = await import("./openGuard");
        if (await isIncidentResolved(env, incidentId)) {
          await tellResolved(env, incidentId, userId);
          return true;
        }
        const slack = buildSlack(env);
        const chan = await new D1Db(env.DB).get<{ channel: string }>(
          "SELECT channel FROM incident_channels WHERE incident_id = ?",
          [incidentId],
        );
        const reason = msg ? `: “${msg}”` : ".";
        if (chan?.channel) {
          const { escalateToUser, escalateRefusal } = await import("./escalate");
          // The user picker also lists apps and yourself (#335).
          const why = await escalateRefusal(slack, userId, target);
          if (why) await slack.postEphemeral(chan.channel, userId, why).catch(() => {});
          else await escalateToUser(env, slack, { incidentId, channelId: chan.channel, from: userId, target, reason, via: "modal", phone });
        }
      }
      return true;
    }
    case FORCE_CLOSE_MODAL_CALLBACK: {
      const reason = val(sub, FC_REASON_BLOCK, FC_REASON_ACTION)?.selected_option?.value;
      const note = val(sub, FC_NOTE_BLOCK, FC_NOTE_ACTION)?.value ?? "";
      const out = await forceCloseIncident(env, incidentId, { actor: `slack:${userId}`, source: "slack" }, reason, note);
      if (out.result === "resolved") {
        await tellResolved(env, incidentId, userId);
      } else if (out.result === "invalid" || out.result === "not_lowest") {
        const chan = await new D1Db(env.DB).get<{ channel: string }>("SELECT channel FROM incident_channels WHERE incident_id = ?", [incidentId]);
        if (chan?.channel) await buildSlack(env).postEphemeral(chan.channel, userId, `Not force closed. ${out.message}`).catch(() => {});
      }
      return true;
    }
    case SEVERITY_MODAL_CALLBACK: {
      const sev = val(sub, SEV_SELECT_BLOCK, SEV_SELECT_ACTION)?.selected_option?.value;
      if ((INCIDENT_SEVERITIES as readonly string[]).includes(sev ?? "")) {
        const result = await setSeverity(env, incidentId, sev as IncidentSeverity, userId);
        if (result === "resolved") {
          await tellResolved(env, incidentId, userId);
          return true;
        }
        // Only a real change is a severity change; the audit log must not record no-ops (#656).
        if (result === "changed") {
          await auditSlack(env, userId, "incident.severity.set", { type: "incident", id: incidentId }, { severity: sev });
        }
      }
      return true;
    }
    default:
      return false;
  }
}

/** Tell the person (only them) that their change hit a resolved incident. */
async function tellResolved(env: Env, incidentId: string, userId: string): Promise<void> {
  const chan = await new D1Db(env.DB).get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  if (!chan?.channel) return;
  const { resolvedNotice } = await import("./openGuard");
  await buildSlack(env).postEphemeral(chan.channel, userId, resolvedNotice(incidentId)).catch(() => {});
}

// keep RESOLVE_NOTE_* referenced for potential future note modal without lint noise
void RESOLVE_NOTE_BLOCK;
void RESOLVE_NOTE_ACTION;
