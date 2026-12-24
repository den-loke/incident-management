/// <reference types="@cloudflare/workers-types" />
// Page on-call from an incident (#641): the "Page on-call" button on the
// pinned card. It starts the same on-call ladder as an alert, /drill page and
// the automatic Engineering Lead page: Slack, then text and call per the
// channel policy, moving on to the next person when nobody acknowledges.
// A drill pages the drill on-call (drillPage.ts); a real incident pages
// Engineering on-call. One page at a time: if one is already waiting for an
// answer, that is shown instead. In drills-only mode real pages are refused.
// Acknowledging the page never makes anyone the lead.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { recordAudit } from "../audit/log";
import type { AlertRow } from "../oncall/alerts";
import { insertIncidentPage } from "../oncall/alertStore";
import { isDrillsOnly } from "./drillsOnly";

export type OnCallPageOutcome =
  | { result: "paged"; alertId: string; target: string; drill: boolean }
  | { result: "already_paging"; alertId: string; drill: boolean }
  | { result: "not_found" }
  | { result: "resolved" }
  | { result: "drills_only" }
  | { result: "no_one_on_call"; drill: boolean };

export function onCallPageText(o: OnCallPageOutcome): string {
  switch (o.result) {
    case "paged":
      return o.drill
        ? `:test_tube: Paging the drill on-call, <@${o.target}>. If they don't acknowledge, the page moves on like a real one.`
        : `:pager: Paging Engineering on-call, <@${o.target}>. If they don't acknowledge, the page moves on to the next person.`;
    case "already_paging":
      return "A page for this incident is already waiting for an answer: see *Paging* on the pinned card. It moves on by itself if nobody acknowledges.";
    case "resolved":
      return "This incident is resolved, so there's nobody to page.";
    case "drills_only":
      return "This workspace is set up for drills only, so real pages are turned off.";
    case "no_one_on_call":
      return o.drill
        ? "Nobody is on the Drill Engineering team yet, so there is no one to page. Add people on the Teams page of the web app first."
        : "Nobody is on call right now, so there's no one to page. Use Escalate to pull in someone by name.";
    default:
      return "I couldn't find this incident.";
  }
}

/** Page on-call for an incident. `by` is a Slack user id or `web:<id>`. */
export async function pageOnCallForIncident(env: Env, incidentId: string, by: string): Promise<OnCallPageOutcome> {
  const db = new D1Db(env.DB);
  const inc = await db.get<{ name: string; severity: string | null; status: string; is_drill: number | null }>(
    "SELECT name, severity, status, is_drill FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return { result: "not_found" };
  if (inc.status === "resolved") return { result: "resolved" };
  const drill = inc.is_drill === 1;
  if (drill) {
    const { pageDrillOnCall } = await import("./drillPage");
    const o = await pageDrillOnCall(env, incidentId, by);
    switch (o.result) {
      case "paged":
        return { result: "paged", alertId: o.alertId, target: o.target, drill: true };
      case "already_paging":
        return { result: "already_paging", alertId: o.alertId, drill: true };
      case "no_drill_team":
        return { result: "no_one_on_call", drill: true };
      case "resolved":
        return { result: "resolved" };
      default:
        return { result: "not_found" };
    }
  }
  if (isDrillsOnly(env)) return { result: "drills_only" };
  // Any page for this incident still waiting (a button page, the automatic
  // lead page, or an alert added to it): show that instead of a second one.
  const open = await db.get<{ id: string }>(
    "SELECT id FROM oncall_alerts WHERE incident_id = ? AND is_drill = 0 AND status = 'firing' AND EXISTS (SELECT 1 FROM oncall_escalations e WHERE e.alert_id = oncall_alerts.id) LIMIT 1",
    [incidentId],
  );
  if (open) return { result: "already_paging", alertId: open.id, drill: false };
  // Through the drill policy (#418), like every incident-side rotation read.
  const { onCallFor } = await import("./drillPolicy");
  const target = await onCallFor(env, incidentId);
  if (!target) return { result: "no_one_on_call", drill: false };

  const id = `alert_${crypto.randomUUID()}`;
  const actor = by.replace(/^web:/, "");
  await insertIncidentPage(env, {
    id,
    source: "manual",
    title: `${incidentId}: ${inc.name}`,
    body: `Paged from ${incidentId} by a responder. Join the incident channel.`,
    severity: inc.severity,
    receivedAt: new Date().toISOString(),
    incidentId,
    attachedBy: actor,
    isDrill: false,
  });
  const alert = await db.get<AlertRow>("SELECT * FROM oncall_alerts WHERE id = ?", [id]);
  const { escalateNew } = await import("../oncall/escalation");
  await escalateNew(env, alert!);
  const { recordTimelineEvent } = await import("./store");
  await recordTimelineEvent(env, incidentId, `Engineering on-call (<@${target.id}>) paged by <@${actor}>.`);
  await recordAudit(env, {
    actor: by.startsWith("web:") ? by : `slack:${by}`,
    action: "incident.page",
    target_type: "incident",
    target_id: incidentId,
    source: by.startsWith("web:") ? "web" : "slack",
    detail: { alert_id: id, target: target.id },
  });
  return { result: "paged", alertId: id, target: target.id, drill: false };
}
