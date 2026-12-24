/// <reference types="@cloudflare/workers-types" />
// Paging the drill on-call (#317). A drill page is a real alert, flagged
// is_drill and linked to its drill, so it runs the normal escalation ladder
// (Slack, then SMS and a phone call, per the channel policy) and can be acked
// the normal ways. The only difference is who it goes to: the drill on-call
// (teams/drill.ts), in the drill's own channel. The real rotation, the on-call
// manager and the shared alerts channel are never involved.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { recordAudit } from "../audit/log";
import type { AlertRow } from "../oncall/alerts";
import { insertIncidentPage } from "../oncall/alertStore";

export type DrillPageOutcome =
  | { result: "paged"; alertId: string; target: string }
  | { result: "not_found" }
  | { result: "not_a_drill" }
  | { result: "resolved" }
  | { result: "already_paging"; alertId: string }
  | { result: "no_drill_team" };

/** What to tell the person who asked, for each outcome. */
export function drillPageText(o: DrillPageOutcome): string {
  switch (o.result) {
    case "paged":
      return `:test_tube: Paging the drill on-call, <@${o.target}>. If they don't acknowledge, the page moves up the ladder like a real one.`;
    case "not_a_drill":
      return "This is a real incident, so there is no drill on-call to page. Use `/incident escalate <@user>` to pull someone in.";
    case "resolved":
      return "This drill is already resolved.";
    case "already_paging":
      return "A drill page is already running for this drill. Acknowledge it before sending another.";
    case "no_drill_team":
      return "Nobody is on the Drill Engineering team yet, so there is no one to page. Add people on the Teams page of the web app first.";
    default:
      return "I couldn't find this drill.";
  }
}

/**
 * Page the drill on-call for a drill. `by` is who asked (a Slack user id, or
 * `web:<id>`), recorded on the page and in the audit trail.
 */
export async function pageDrillOnCall(env: Env, incidentId: string, by: string): Promise<DrillPageOutcome> {
  const db = new D1Db(env.DB);
  const inc = await db.get<{ name: string; severity: string | null; status: string; is_drill: number | null }>(
    "SELECT name, severity, status, is_drill FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return { result: "not_found" };
  if (inc.is_drill !== 1) return { result: "not_a_drill" };
  if (inc.status === "resolved") return { result: "resolved" };
  const open = await db.get<{ id: string }>(
    "SELECT id FROM oncall_alerts WHERE is_drill = 1 AND incident_id = ? AND status = 'firing'",
    [incidentId],
  );
  if (open) return { result: "already_paging", alertId: open.id };

  const { drillOnCall, drillTurn } = await import("../teams/drill");
  const receivedAt = new Date().toISOString();
  const target = await drillOnCall(env, await drillTurn(env, receivedAt));
  if (!target) return { result: "no_drill_team" };

  const id = `alert_${crypto.randomUUID()}`;
  const actor = by.replace(/^web:/, "");
  await insertIncidentPage(env, {
    id,
    source: "drill",
    title: inc.name,
    body: `Drill page for ${incidentId}.`,
    severity: inc.severity,
    receivedAt,
    incidentId,
    attachedBy: actor,
    isDrill: true,
  });
  const alert = await db.get<AlertRow>("SELECT * FROM oncall_alerts WHERE id = ?", [id]);
  const { escalateNew } = await import("../oncall/escalation");
  await escalateNew(env, alert!);
  const { recordTimelineEvent } = await import("./store");
  await recordTimelineEvent(env, incidentId, `Drill on-call (<@${target.id}>) paged by <@${actor}>.`);
  await recordAudit(env, {
    actor: by.startsWith("web:") ? by : `slack:${by}`,
    action: "drill.page",
    target_type: "incident",
    target_id: incidentId,
    source: by.startsWith("web:") ? "web" : "slack",
    detail: { alert_id: id, target: target.id },
  });
  return { result: "paged", alertId: id, target: target.id };
}
