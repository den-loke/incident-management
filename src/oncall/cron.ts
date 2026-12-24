/// <reference types="@cloudflare/workers-types" />
// On-call scheduled work. See docs/SPEC_ONCALL.md §2/§3.
//
// Cron-driven rather than live timers, so it survives Worker restarts:
//   - daily  → generateShifts() keeps ~4 weeks of rotation materialised ahead.
//   - ~1 min → sweepEscalations() (added in build slice 3) fires the next level.
// Dispatch is by the fired cron expression so one Worker serves both cadences.

import { isDrillsOnly } from "../incidents/drillsOnly";
import type { Env } from "../env";
import { auditSystem } from "../audit/log";
import { generateShifts } from "./rotation";
import { sweepEscalations } from "./escalation";
import { pollPartnerStatus } from "./partnerMonitor";
import { reconcileMaintenance } from "../maintenance/service";
import { sweepActionItemNudges } from "../postmortem/nudges";
import { sweepStakeholderReminders } from "../incidents/reminders";
import { sweepEscalationNudges } from "../incidents/escalate";
import { sweepUnclaimedLeadPages } from "../incidents/leadPage";
import { buildRouterSlack } from "../slack/eventRouter";

// Cron expressions declared in wrangler.jsonc [triggers].
const SHIFT_GEN_CRON = "0 0 * * *"; // daily at 00:00 UTC — top up the rotation
const ESCALATION_SWEEP_CRON = "* * * * *"; // every minute — advance unacked escalations

export async function runOncallScheduled(
  event: ScheduledController,
  env: Env,
): Promise<void> {
  switch (event.cron) {
    case SHIFT_GEN_CRON: {
      const { inserted } = await generateShifts(env);
      if (inserted > 0) {
        await auditSystem(env, "cron", "oncall.shifts.generate", null, { inserted });
      }
      break;
    }
    case ESCALATION_SWEEP_CRON:
      await sweepEscalations(env);
      // Scheduled maintenance: activate/complete windows on the minute tick.
      await reconcileMaintenance(env);
      // Stakeholder-waiting reminders: nudge the lead when an open incident has
      // gone quiet past its severity threshold. Piggybacks the 1-min tick; the
      // per-severity + last_reminded_at gating keeps it from nudging every minute.
      await sweepStakeholderReminders(env);
      // Unanswered person-to-person escalations: one note naming who is on call (#279).
      await sweepEscalationNudges(env, buildRouterSlack(env)).catch(() => ({ nudged: 0 }));
      // SEV1/SEV2 partner or minor incident still without an Engineering Lead
      // after its window: page Engineering on-call once (#368).
      await sweepUnclaimedLeadPages(env).catch(() => ({ paged: 0 }));
      // Drills closed 7+ days ago archive themselves (#626), a few per tick.
      {
        const { sweepAutoArchiveDrills } = await import("../incidents/archive");
        await sweepAutoArchiveDrills(env).catch(() => ({ archived: 0 }));
      }
      // Overdue post-mortem follow-ups: DM the owner (#275). Self-throttled.
      await sweepActionItemNudges(env);
      // Partner status-page monitor: piggyback on the 1-min sweep but poll only
      // every 5th minute (partner feeds are cheap but per-minute is impolite).
      // No new cron trigger needed. No-op when PARTNER_STATUS_FEEDS is unset.
      // Skipped in drills-only mode (#547): a partner outage must not raise a real alert.
      if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 0 && !isDrillsOnly(env)) {
        await pollPartnerStatus(env);
      }
      break;
    default:
      // Unknown cron: run both idempotent maintenance passes as a safe default.
      await generateShifts(env);
      await sweepEscalations(env);
      break;
  }
}
