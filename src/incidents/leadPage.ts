/// <reference types="@cloudflare/workers-types" />
// Page Engineering on-call when an incident needs an Engineering Lead only
// because of its severity and nobody has claimed it (#368).
//
// A partner (external) or minor (support) incident at SEV1/SEV2 gets a Full
// response (#366), so it needs an Engineering Lead, but nothing paged
// Engineering when it opened. If the lead is still unclaimed after the
// severity's window (SEV1 5 min, SEV2 10 min, as for escalations), raise one
// on-call alert linked to the incident and run the normal escalation ladder:
// Slack, then SMS and a voice call through the Twilio notifiers, per the
// channel policy (Twilio only when ONCALL_TWILIO_* is set). Once per incident.
//
// A drill's page is flagged is_drill, so the ladder pages the drill on-call,
// never the real rotation (#317). Internal incidents and SEV3 are untouched.

import { sevCode } from "../status/severityScheme";
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { auditSystem } from "../audit/log";
import { scaledDurationMs } from "../timeScale";
import type { AlertRow } from "../oncall/alerts";
import { insertIncidentPage, resolveLeadPagesNoLongerNeeded } from "../oncall/alertStore";
import { ESCALATE_NUDGE_MIN } from "./escalate";

/** Window before the page, by severity (minutes). Only SEV1/SEV2 qualify. */
export const LEAD_PAGE_MIN: Record<"sev1" | "sev2", number> = {
  sev1: ESCALATE_NUDGE_MIN.sev1,
  sev2: ESCALATE_NUDGE_MIN.sev2,
};

interface Candidate {
  id: string;
  name: string;
  severity: "sev1" | "sev2";
  is_drill: number | null;
  eligible_since: string | null;
}

/** Open, SEV1/SEV2, partner or minor route, no Engineering Lead, never paged. */
const NEEDS_LEAD = `
  i.status != 'resolved'
  AND i.severity IN ('sev1', 'sev2')
  AND i.routing_path IN ('external', 'support')
  AND NOT EXISTS (SELECT 1 FROM incident_roles r WHERE r.incident_id = i.id AND r.role = 'engineering_lead')`;

/**
 * Cron sweep (1-minute tick). Starts the window for newly qualifying
 * incidents, forgets ones that stopped qualifying before their page, pages the
 * ones whose window has passed, and stops the ladder of a page whose incident
 * no longer needs an Engineering Lead (lead claimed, resolved, severity lowered
 * or route made internal).
 */
export async function sweepUnclaimedLeadPages(env: Env, now: Date = new Date()): Promise<{ paged: number }> {
  const db = new D1Db(env.DB);
  const nowIso = now.toISOString();

  // Stopped qualifying before the page (lead claimed, severity dropped, route
  // made internal, resolved): forget it, so a later need starts a new window.
  await db.run(
    `DELETE FROM incident_lead_pages
      WHERE paged_at IS NULL
        AND incident_id NOT IN (SELECT i.id FROM incidents i WHERE ${NEEDS_LEAD})`,
  );
  // A page whose incident no longer needs an Engineering Lead has done its
  // job (lead claimed, resolved) or lost its reason (severity lowered to
  // SEV3/SEV4, route made internal): stop the ladder climbing (#414).
  await resolveLeadPagesNoLongerNeeded(env, NEEDS_LEAD);

  const rows = await db.all<Candidate>(
    `SELECT i.id, i.name, i.severity, i.is_drill, p.eligible_since
       FROM incidents i LEFT JOIN incident_lead_pages p ON p.incident_id = i.id
      WHERE ${NEEDS_LEAD} AND (p.incident_id IS NULL OR p.paged_at IS NULL)`,
  );
  let paged = 0;
  for (const r of rows) {
    if (!r.eligible_since) {
      await db.run(
        "INSERT OR IGNORE INTO incident_lead_pages (incident_id, eligible_since) VALUES (?, ?)",
        [r.id, nowIso],
      );
      continue;
    }
    const windowMs = scaledDurationMs(env, LEAD_PAGE_MIN[r.severity] * 60_000);
    if (now.getTime() - new Date(r.eligible_since).getTime() < windowMs) continue;
    if (await pageForLead(env, r, nowIso)) paged++;
  }
  return { paged };
}

async function pageForLead(env: Env, r: Candidate, nowIso: string): Promise<boolean> {
  const db = new D1Db(env.DB);
  const alertId = `alert_${crypto.randomUUID()}`;
  // Claim the page first, so an overlapping tick can't page twice.
  const claim = await env.DB.prepare(
    "UPDATE incident_lead_pages SET paged_at = ?, alert_id = ? WHERE incident_id = ? AND paged_at IS NULL",
  )
    .bind(nowIso, alertId, r.id)
    .run();
  if (claim.meta.changes !== 1) return false;

  const sev = sevCode(r.severity);
  const minutes = LEAD_PAGE_MIN[r.severity];
  await insertIncidentPage(env, {
    id: alertId,
    source: "lead_unclaimed",
    title: `${r.id} needs an Engineering Lead: ${r.name}`,
    body: `${sev} with no Engineering Lead after ${minutes} min. Join the incident channel and take Engineering Lead.`,
    severity: r.severity,
    receivedAt: nowIso,
    incidentId: r.id,
    attachedBy: null,
    isDrill: r.is_drill === 1,
  });
  const alert = await db.get<AlertRow>("SELECT * FROM oncall_alerts WHERE id = ?", [alertId]);
  const { escalateNew } = await import("../oncall/escalation");
  await escalateNew(env, alert!);
  const { recordTimelineEvent } = await import("./store");
  await recordTimelineEvent(
    env,
    r.id,
    `${r.is_drill === 1 ? "Drill on-call" : "Engineering on-call"} paged automatically: ${sev} with no Engineering Lead after ${minutes} min.`,
  );
  await auditSystem(env, "cron", "incident.lead_unclaimed.page", { type: "incident", id: r.id }, {
    alert_id: alertId,
    severity: r.severity,
    window_min: minutes,
  });
  return true;
}
