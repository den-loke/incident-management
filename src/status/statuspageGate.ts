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
//   3. 👍/✅ on that message (dispatchAccept in incidents/suggestions.ts) calls
//      publishStatuspageUpdate, which creates or updates the Statuspage incident.
//      ❌ skips it. A newer proposal supersedes an older pending one.
//
// Anyone may approve: invariant 5 says never hard-require an unclaimed role, so
// the Support Lead is prompted but isn't the only possible approver.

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
  | { posted: false; reason: "not_configured" | "below_threshold" | "no_channel" | "no_incident" };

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
  const inc = await db.get<{ severity: string | null }>("SELECT severity FROM incidents WHERE id = ?", [incidentId]);
  if (!inc) return { posted: false, reason: "no_incident" };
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
  const who = csl ? `<@${csl.slack_user_id}>, approve` : "Approve";

  // Only the newest proposal is live: an older pending one is superseded.
  await db.run(
    "UPDATE incident_suggestions SET status = 'rejected', decided_by = 'system:superseded', decided_at = ? WHERE incident_id = ? AND kind = 'statuspage_update' AND status = 'pending'",
    [new Date().toISOString(), incidentId],
  );

  const ts = await slack.postMessage(
    ch.channel,
    `:loudspeaker: *Customer update for Statuspage* (${SEVERITY_LABEL[sev]}, status *${payload.status}*):\n${quote(payload.body)}\n${who} with :+1: to publish it to customers, or :x: to skip.`,
  );
  const { recordSuggestion } = await import("../incidents/suggestions");
  await recordSuggestion(env, { incidentId, channel: ch.channel, ts, kind: "statuspage_update", payload });
  try {
    await slack.addReaction(ch.channel, ts, "+1");
    await slack.addReaction(ch.channel, ts, "x");
  } catch {
    /* non-fatal: reacting by hand still works */
  }
  return { posted: true, ts };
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
