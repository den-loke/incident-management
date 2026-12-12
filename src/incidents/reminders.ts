/// <reference types="@cloudflare/workers-types" />
// Stakeholder-waiting reminders — build brief pain point #1 (stakeholders left
// waiting for updates). A cron sweep compares each OPEN incident's last_updated_at
// against a per-severity threshold and nudges the incident lead in the incident's
// Slack channel to post an update. See ROADMAP → "Stakeholder-waiting reminders".
//
// Hard-coded thresholds (single-tenant stance — no config surface, no AI):
//   SEV1 / SEV2 → 15 min,  SEV3 → 60 min.
// Posting ANY update bumps last_updated_at (migration 0015 write path), which
// resets the clock — the reminder is a PROMPT to post, not a hard nag. To avoid
// re-nudging every minute once overdue, we stamp last_reminded_at (migration 0018)
// and require a full threshold window since the last nudge too.

import type { Env } from "../env";
import { scaledDurationMs } from "../timeScale";
import { auditSystem } from "../audit/log";
import { D1Db } from "../status/d1";
import type { SlackClient } from "../clients/slack";
import { WebApiSlackClient } from "../clients/slack";
import { FakeSlackClient } from "../clients/fakeSlack";
import type { IncidentSeverity, IncidentStatus } from "../status/types";
import { soakActive, soakEndedBlocks, soakEndedText } from "./soak";

// Test seam (same pattern as the notifier / postmortem service).
let slackOverride: ((env: Env) => SlackClient) | undefined;
export function __setReminderSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  slackOverride = f;
}
function buildSlack(env: Env): SlackClient {
  if (slackOverride) return slackOverride(env);
  if (env.AUTH_MODE === "bypass") return new FakeSlackClient(true);
  return new WebApiSlackClient(env.SLACK_BOT_TOKEN);
}

/** Nudges per quiet spell before we stop; each gap doubles (1x, 2x, 4x, 8x threshold). #267 */
export const MAX_REMINDERS = 5;

/** Per-severity staleness threshold in minutes. Hard-coded (Den, 2026-09-08). */
export const REMINDER_THRESHOLD_MIN: Record<IncidentSeverity, number> = {
  sev1: 15,
  sev2: 15,
  sev3: 60,
  sev4: 60,
};

function thresholdMs(env: Env, severity: IncidentSeverity): number {
  return scaledDurationMs(env, (REMINDER_THRESHOLD_MIN[severity] ?? 60) * 60_000);
}

/**
 * The threshold as the reminder states it. Under test-time compression the
 * sweep fires on the scaled window, so say so rather than claim the nominal
 * 15 min while nudging every minute.
 */
export function thresholdLabel(severity: IncidentSeverity, effectiveMs: number): string {
  const nominal = REMINDER_THRESHOLD_MIN[severity] ?? 60;
  const sev = severity.toUpperCase();
  if (Math.abs(effectiveMs - nominal * 60_000) < 1_000) return `${sev} threshold ${nominal} min`;
  const secs = Math.round(effectiveMs / 1_000);
  const effective = secs < 120 ? `${secs} s` : `${Math.round(secs / 60)} min`;
  return `${sev} threshold ${nominal} min, compressed to ${effective} on test`;
}

interface OpenIncidentRow {
  id: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  last_updated_at: string | null;
  created_at: string;
  last_reminded_at: string | null;
  reminder_count: number;
  monitoring_until: string | null; // soak check-back time (#280)
  soak_prompted_at: string | null;
  channel: string | null;
  lead: string | null; // Customer Support Lead if assigned, else Engineering Lead
  csl: string | null;
  el: string | null;
  resolve_requested_by: string | null; // pending (unconfirmed) joint-resolve request
  resolve_requested_at: string | null;
}

/** Strip a surface prefix (`web:`) so the same person compares equal everywhere. */
function personOf(actor: string): string {
  return actor.replace(/^web:/, "");
}

/** Render an actor for Slack: a mention for Slack user ids, plain text otherwise. */
function mentionOf(actor: string): string {
  const id = personOf(actor);
  return /^[UW][A-Z0-9]{6,}$/.test(id) ? `<@${id}>` : id;
}

/**
 * Elapsed time as the incident experiences it. Under test-time compression a
 * scaled threshold fires after a few real seconds, so report the elapsed time
 * in the same (nominal) units as the threshold rather than "~0 min".
 */
export function elapsedLabel(env: Env, realMs: number): string {
  const factor = 60_000 / scaledDurationMs(env, 60_000);
  const mins = Math.round((realMs * factor) / 60_000);
  if (mins < 120) return `~${mins} min`;
  return `~${Math.round(mins / 60)} h`;
}

/**
 * Who should act on a pending resolve request: someone OTHER than the requester.
 * Prefer the Customer Support Lead (the intended second signer), then the
 * Engineering Lead, else the whole channel.
 */
export function resolveNudgeTarget(requestedBy: string, csl: string | null, el: string | null): string {
  const requester = personOf(requestedBy);
  for (const who of [csl, el]) {
    if (who && personOf(who) !== requester) return `<@${who}>`;
  }
  return "<!channel>";
}

/**
 * Nudge the lead of each OPEN incident that has gone quiet past its severity
 * threshold. Returns how many reminders were posted. Best-effort per incident —
 * a Slack failure on one incident never blocks the others or the rest of the
 * cron tick. Skips incidents with no Slack channel (nowhere to post).
 */
export async function sweepStakeholderReminders(
  env: Env,
  now: Date = new Date(),
): Promise<{ reminded: number }> {
  const db = new D1Db(env.DB);
  // Prefer the Customer Support Lead (owns comms); fall back to Engineering Lead.
  const rows = await db.all<OpenIncidentRow>(
    `SELECT i.id, i.severity, i.status,
            i.last_updated_at, i.created_at, i.last_reminded_at, i.reminder_count,
            i.monitoring_until, i.soak_prompted_at,
            ic.channel AS channel,
            COALESCE(csl.slack_user_id, el.slack_user_id) AS lead,
            csl.slack_user_id AS csl, el.slack_user_id AS el,
            rr.requested_by AS resolve_requested_by,
            rr.requested_at AS resolve_requested_at
       FROM incidents i
       LEFT JOIN incident_channels ic ON ic.incident_id = i.id
       LEFT JOIN incident_roles csl ON csl.incident_id = i.id AND csl.role = 'customer_support_lead'
       LEFT JOIN incident_roles el  ON el.incident_id = i.id AND el.role = 'engineering_lead'
       LEFT JOIN incident_resolution_requests rr
              ON rr.incident_id = i.id AND rr.confirmed_at IS NULL
      WHERE i.status != 'resolved'`,
  );

  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  let reminded = 0;

  for (const inc of rows) {
    if (!inc.channel) continue; // nowhere to post (web-declared, no Slack channel)
    const threshold = thresholdMs(env, inc.severity);
    // A Monitoring soak (#280): the team chose to wait, so don't chase it for
    // updates. When the check-back time arrives, ask once: resolve, or extend?
    // A pending resolve request is still nudged below, soak or not.
    if (inc.status === "monitoring" && inc.monitoring_until && !inc.resolve_requested_by) {
      if (soakActive(inc, nowMs)) continue;
      if (!inc.soak_prompted_at) {
        const who = inc.lead ? `<@${inc.lead}>` : "<!channel>";
        try {
          // Claim the prompt first, so two overlapping sweeps post it once.
          const claim = await env.DB.prepare(
            "UPDATE incidents SET soak_prompted_at = ?, last_reminded_at = ?, reminder_count = 0 WHERE id = ? AND soak_prompted_at IS NULL AND monitoring_until = ? AND status = 'monitoring'",
          )
            .bind(nowIso, nowIso, inc.id, inc.monitoring_until)
            .run();
          if (!claim.meta?.changes) continue;
          try {
            const ts = await buildSlack(env).postBlocks(inc.channel, soakEndedText(who), soakEndedBlocks(who));
            // Kept so whatever settles the question can take the buttons off (#357).
            await db
              .run("UPDATE incidents SET soak_prompt_ts = ? WHERE id = ? AND soak_prompted_at = ?", [ts, inc.id, nowIso])
              .catch(() => {});
          } catch (err) {
            // Not delivered: release the claim so the next sweep asks again.
            await db.run("UPDATE incidents SET soak_prompted_at = NULL WHERE id = ? AND soak_prompted_at = ?", [inc.id, nowIso]);
            throw err;
          }
          await auditSystem(env, "reminders", "incident.soak_ended", { type: "incident", id: inc.id });
          try {
            const { refreshDashboard } = await import("./dashboard");
            await refreshDashboard(env, inc.id);
          } catch {
            /* non-fatal: the card is a mirror */
          }
          reminded++;
        } catch {
          /* best-effort: a Slack failure on one incident must not block the others */
        }
        continue;
      }
      // Prompted and nobody answered: the usual reminders resume from the prompt.
    }
    // An update (or other activity) since the last nudge starts a fresh spell.
    let count = inc.reminder_count ?? 0;
    if (
      count > 0 &&
      inc.last_reminded_at &&
      inc.last_updated_at &&
      new Date(inc.last_updated_at).getTime() > new Date(inc.last_reminded_at).getTime()
    ) {
      count = 0;
      await db.run("UPDATE incidents SET reminder_count = 0 WHERE id = ?", [inc.id]);
    }
    if (count >= MAX_REMINDERS) continue; // gone quiet on purpose; an update re-arms it
    // Back off: wait threshold * 2^count since the previous reminder.
    if (inc.last_reminded_at && nowMs - new Date(inc.last_reminded_at).getTime() < threshold * 2 ** count) {
      continue;
    }
    const tail = count === 0 ? "" : ` (reminder ${count + 1} of ${MAX_REMINDERS}${count + 1 === MAX_REMINDERS ? ", the last one until someone posts an update" : ""})`;

    let text: string;
    let action: string;
    if (inc.resolve_requested_by && inc.resolve_requested_at) {
      // A resolve is waiting on a second person. Posting an update doesn't
      // help, so nudge someone other than the requester to confirm or reject
      // instead of asking for a stakeholder update (#146).
      const sinceRequest = nowMs - new Date(inc.resolve_requested_at).getTime();
      if (sinceRequest < threshold) continue;
      const who = resolveNudgeTarget(inc.resolve_requested_by, inc.csl, inc.el);
      text =
        `:hourglass_flowing_sand: ${who} — resolve requested by ${mentionOf(inc.resolve_requested_by)} ` +
        `${elapsedLabel(env, sinceRequest)} ago and still waiting for a second person ` +
        `(${thresholdLabel(inc.severity, threshold)}). ` +
        `Click Confirm resolve or Cancel on the request so the incident doesn't stay open.${tail}`;
      action = "incident.resolve_pending_reminder";
    } else {
      // Clock since last activity: last update, else creation.
      const sinceUpdate = nowMs - new Date(inc.last_updated_at ?? inc.created_at).getTime();
      if (sinceUpdate < threshold) continue; // still fresh
      const who = inc.lead ? `<@${inc.lead}>` : "<!channel>";
      text =
        `:hourglass_flowing_sand: ${who} — no update on this incident for ${elapsedLabel(env, sinceUpdate)} ` +
        `(${thresholdLabel(inc.severity, threshold)}). ` +
        `Post an update for stakeholders — even "no change, still investigating" resets the clock.${tail}`;
      action = "incident.stakeholder_reminder";
    }

    try {
      await buildSlack(env).postMessage(inc.channel, text);
      await db.run("UPDATE incidents SET last_reminded_at = ?, reminder_count = ? WHERE id = ?", [nowIso, count + 1, inc.id]);
      await auditSystem(env, "reminders", action, { type: "incident", id: inc.id });
      reminded++;
    } catch {
      /* best-effort: a Slack failure on one incident must not block the others */
    }
  }
  return { reminded };
}
