/// <reference types="@cloudflare/workers-types" />
// The outbound-to-customers gate (NORTH_STAR invariant 6): the only human 👍 in
// the product. Internal updates stay automatic; a customer-facing Statuspage
// update goes out only after someone approves it in the incident channel.
//
// Flow:
//   1. A responder posts a status update or resolves (incident DO).
//   2. proposeStatuspageUpdate: if Statuspage is configured and the incident's
//      severity is at or above STATUSPAGE_MIN_SEVERITY, the bot posts the
//      proposed customer update, mentions the Customer Support Lead if claimed,
//      and tracks it as an `statuspage_update` suggestion.
//   3. The Publish button on that message (dispatchAccept in
//      incidents/suggestions.ts) calls publishStatuspageUpdate, which creates or
//      updates the Statuspage incident. Skip leaves customers untouched. A newer
//      proposal supersedes an older pending one. Once decided (or superseded)
//      the prompt is rewritten without its buttons. Proposals posted before the
//      buttons existed still take 👍/❌ reactions.
//
// Anyone may approve: invariant 5 says never hard-require an unclaimed role, so
// the Support Lead is prompted but isn't the only possible approver.

import { incidentKind, mayReach } from "../incidents/drillPolicy";
import type { Env } from "../env";
import type { SlackClient } from "../clients/slack";
import { D1Db } from "./d1";
import { StatuspageSink, type StatuspageOptions } from "./statuspageSink";
import {
  SEVERITY_LABEL,
  SEVERITY_RANK,
  isIncidentSeverity,
  type IncidentSeverity,
  type IncidentStatus,
} from "./types";

export const DEFAULT_MIN_SEVERITY: IncidentSeverity = "sev2";

/** Button action_ids on the proposal (handled in slack/interactivity.ts). */
export const SP_PUBLISH_ACTION = "sp_publish";
export const SP_SKIP_ACTION = "sp_skip";

let optsOverride: StatuspageOptions | undefined;
/** Test hook: route the sink's HTTP calls to a fake Statuspage. */
export function __setStatuspageOptions(o: StatuspageOptions | undefined): void {
  optsOverride = o;
}

export function statuspageConfigured(env: Env): boolean {
  return Boolean(env.STATUSPAGE_API_KEY && env.STATUSPAGE_PAGE_ID);
}

export function minSeverity(env: Env): IncidentSeverity {
  return isIncidentSeverity(env.STATUSPAGE_MIN_SEVERITY) ? env.STATUSPAGE_MIN_SEVERITY : DEFAULT_MIN_SEVERITY;
}

export function buildStatuspageSink(env: Env): StatuspageSink {
  return new StatuspageSink(env.STATUSPAGE_API_KEY!, env.STATUSPAGE_PAGE_ID!, new D1Db(env.DB), {
    baseUrl: env.STATUSPAGE_API_BASE,
    ...optsOverride,
  });
}

export interface StatuspagePayload {
  body: string;
  status: IncidentStatus;
}

export type ProposeOutcome =
  | { posted: true; ts: string }
  | { posted: false; reason: "not_configured" | "below_threshold" | "no_channel" | "no_incident" | "drill" };

function quote(text: string): string {
  return text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

/** Ask the channel to approve a customer-facing update (best-effort for callers). */
export async function proposeStatuspageUpdate(
  env: Env,
  slack: SlackClient,
  incidentId: string,
  payload: StatuspagePayload,
): Promise<ProposeOutcome> {
  if (!statuspageConfigured(env)) return { posted: false, reason: "not_configured" };
  const db = new D1Db(env.DB);
  const inc = await db.get<{ severity: string | null; is_drill: number | null }>(
    "SELECT severity, is_drill FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return { posted: false, reason: "no_incident" };
  // A drill never reaches the real Statuspage (#317). It may still exercise the
  // prompt against a stand-in, which is what STATUSPAGE_API_BASE points at.
  if (!mayReach(env, inc.is_drill === 1 ? "drill" : "real", "statuspage")) return { posted: false, reason: "drill" };
  const sev = isIncidentSeverity(inc.severity) ? inc.severity : null;
  if (!sev || SEVERITY_RANK[sev] < SEVERITY_RANK[minSeverity(env)]) {
    return { posted: false, reason: "below_threshold" };
  }
  const ch = await db.get<{ channel: string }>("SELECT channel FROM incident_channels WHERE incident_id = ?", [incidentId]);
  if (!ch?.channel) return { posted: false, reason: "no_channel" };

  const csl = await db.get<{ slack_user_id: string }>(
    "SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'customer_support_lead'",
    [incidentId],
  );
  const who = csl ? `<@${csl.slack_user_id}>, publish` : "Publish";

  // Only the newest proposal is live: an older pending one is superseded, and
  // its prompt loses its buttons so nobody approves stale text.
  const older = await db.all<{ channel: string; ts: string; payload: string | null }>(
    "SELECT channel, ts, payload FROM incident_suggestions WHERE incident_id = ? AND kind = 'statuspage_update' AND status = 'pending'",
    [incidentId],
  );
  await db.run(
    "UPDATE incident_suggestions SET status = 'rejected', decided_by = 'system:superseded', decided_at = ? WHERE incident_id = ? AND kind = 'statuspage_update' AND status = 'pending'",
    [new Date().toISOString(), incidentId],
  );
  for (const o of older) {
    await settleStatuspagePrompt(slack, { channel: o.channel, ts: o.ts }, parseProposal(o.payload), "superseded");
  }

  const text = `${proposalText(sev, payload)}\n${who} this to customers, or skip it?`;
  const ts = await slack.postBlocks(ch.channel, text, [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      block_id: "sp_publish_prompt",
      elements: [
        {
          type: "button",
          action_id: SP_PUBLISH_ACTION,
          style: "primary",
          text: { type: "plain_text", text: "Publish to Statuspage" },
          value: incidentId,
        },
        {
          type: "button",
          action_id: SP_SKIP_ACTION,
          text: { type: "plain_text", text: "Skip" },
          value: incidentId,
        },
      ],
    },
  ]);
  const { recordSuggestion } = await import("../incidents/suggestions");
  await recordSuggestion(env, { incidentId, channel: ch.channel, ts, kind: "statuspage_update", payload: { ...payload, ui: "buttons" } });
  return { posted: true, ts };
}

function proposalText(sev: IncidentSeverity | null, payload: Partial<StatuspagePayload>): string {
  const label = sev ? `${SEVERITY_LABEL[sev]}, ` : "";
  return `:loudspeaker: *Customer update for Statuspage* (${label}status *${payload.status ?? "?"}*):\n${quote(payload.body ?? "")}`;
}

function parseProposal(raw: string | null): Partial<StatuspagePayload> {
  try {
    return raw ? (JSON.parse(raw) as Partial<StatuspagePayload>) : {};
  } catch {
    return {};
  }
}

/**
 * Rewrite a proposal once it is decided or superseded: the text stays for the
 * record, the buttons go. Best-effort: the decision stands if Slack can't be edited.
 */
export async function settleStatuspagePrompt(
  slack: SlackClient,
  where: { channel: string; ts: string },
  payload: Partial<StatuspagePayload>,
  outcome: "approved" | "skipped" | "superseded",
  userId?: string,
  opts: { clearSeededReactions?: boolean } = {},
): Promise<void> {
  const who = userId ? `<@${userId.replace(/^web:/, "")}>` : "someone";
  const tail =
    outcome === "approved"
      ? `:white_check_mark: Approved for customers by ${who}.`
      : outcome === "skipped"
        ? `:no_entry_sign: Skipped by ${who}. Not sent to customers.`
        : "_Superseded by a newer update. Not sent to customers._";
  const text = `${proposalText(null, payload)}\n${tail}`;
  try {
    await slack.updateMessage(where.channel, where.ts, text, [{ type: "section", text: { type: "mrkdwn", text } }]);
  } catch {
    /* non-fatal */
  }
  if (opts.clearSeededReactions && slack.removeReaction) {
    for (const emoji of ["+1", "x"]) {
      try {
        await slack.removeReaction(where.channel, where.ts, emoji);
      } catch {
        /* non-fatal */
      }
    }
  }
}

/** Publish an approved update to Statuspage, then say so in the channel. */
export async function publishStatuspageUpdate(
  env: Env,
  slack: SlackClient,
  incidentId: string,
  payload: StatuspagePayload,
  approvedBy: string,
  where?: { channel: string; ts: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!statuspageConfigured(env)) return { ok: false, error: "Statuspage is not configured" };
  // Checked again at publish time: the approval may come long after the proposal.
  const kind = await incidentKind(env, incidentId);
  if (!mayReach(env, kind, "statuspage")) {
    return { ok: false, error: kind === "drill" ? "Drills are never published to Statuspage" : "Incident not found" };
  }
  try {
    await buildStatuspageSink(env).appendIncidentUpdate(incidentId, payload.body, payload.status, undefined, `slack:${approvedBy}`);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    if (where) {
      try {
        await slack.postMessage(where.channel, `:warning: Publishing to Statuspage failed: ${error}. Try again by posting the update again.`);
      } catch {
        /* non-fatal */
      }
    }
    return { ok: false, error };
  }
  if (where) {
    try {
      await slack.postMessage(where.channel, `:white_check_mark: Published to Statuspage, approved by <@${approvedBy}>.`);
    } catch {
      /* non-fatal */
    }
  }
  return { ok: true };
}
