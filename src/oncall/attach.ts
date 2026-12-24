/// <reference types="@cloudflare/workers-types" />
// Attach an alert to an incident that is already open (issue #227).
//
// Real incidents trip more than one alert. Promoting each to its own incident
// makes duplicates; leaving them unlinked orphans them (recovery says "declare",
// the incident never hears). Attaching sets the same oncall_alerts.incident_id
// link a promotion does, so everything that already follows that link applies:
// re-fires are noted in the incident channel without paging, recovery is noted
// there, and the page says "Handled in #inc-n".

import { sevCode } from "../status/severityScheme";
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { escapeMrkdwn } from "../slack/escape";
import { getAlert, type AlertRow } from "./alerts";
import { ackAlert, latestAck } from "./escalation";
import { attachAlert, releaseFromResolvedIncident } from "./alertStore";
import { auditSystem } from "../audit/log";
import { ackerLabel, notifyIncidentOfAlert, refreshAlertMessages } from "./notifier";

/** How many open incidents the Slack picker offers. */
export const ATTACH_PICKER_LIMIT = 10;

export type AttachRefusal =
  | "alert_not_found"
  | "alert_recovered"
  | "already_linked"
  | "incident_not_found"
  | "incident_resolved"
  | "promotion_in_progress";

export type AttachOutcome =
  | { result: "attached"; incidentId: string; channel: string | null }
  | { result: "refused"; reason: AttachRefusal; incidentId?: string };

/** Open incidents an alert could be attached to, newest first. */
export async function listAttachTargets(
  env: Env,
): Promise<{ incidents: { id: string; name: string }[]; more: boolean }> {
  const rows = await new D1Db(env.DB).all<{ id: string; name: string }>(
    "SELECT id, name FROM incidents WHERE status != 'resolved' ORDER BY created_at DESC LIMIT ?",
    [ATTACH_PICKER_LIMIT + 1],
  );
  return { incidents: rows.slice(0, ATTACH_PICKER_LIMIT), more: rows.length > ATTACH_PICKER_LIMIT };
}

/** Plain-words reason for a refusal, for an ephemeral reply or an API message. */
export function attachRefusalText(reason: AttachRefusal, incidentId?: string): string {
  switch (reason) {
    case "alert_not_found":
      return "That alert no longer exists.";
    case "alert_recovered":
      return "This alert already recovered, so there is nothing to add.";
    case "already_linked":
      return `This alert is already being handled in ${incidentId ?? "an incident"}.`;
    case "incident_not_found":
      return "That incident does not exist.";
    case "incident_resolved":
      return "That incident is already resolved. Pick an open one, or create an incident from the alert.";
    case "promotion_in_progress":
      return "Someone is creating an incident from this alert right now. Try again in a moment.";
  }
}

async function refusalFor(env: Env, db: D1Db, alertId: string, incidentId: string): Promise<AttachOutcome> {
  const alert = await getAlert(env, alertId);
  if (!alert) return { result: "refused", reason: "alert_not_found" };
  if (alert.incident_id) return { result: "refused", reason: "already_linked", incidentId: alert.incident_id };
  if (alert.status === "resolved") return { result: "refused", reason: "alert_recovered" };
  const inc = await db.get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
  if (!inc) return { result: "refused", reason: "incident_not_found" };
  if (inc.status === "resolved") return { result: "refused", reason: "incident_resolved" };
  return { result: "refused", reason: "promotion_in_progress" };
}

/**
 * Unlink an open alert from its incident if that incident is resolved (#535),
 * so Add to open incident can move it. Audited; best-effort.
 */
export async function releaseStranded(env: Env, alertId: string): Promise<void> {
  const released = await releaseFromResolvedIncident(env, alertId);
  if (released) {
    await auditSystem(env, "attach", "alert.release_resolved", { type: "alert", id: alertId }, { incident_id: released });
  }
}

/**
 * Attach an open alert to an open incident. `by` is a Slack user id or a
 * `web:` id. One conditional UPDATE decides it, so two people picking
 * different incidents at once link the alert once, and a Create incident click
 * in flight (promote claim) is never overtaken.
 *
 * Attaching also acks the alert: a person has said where it is being handled,
 * so the ladder stops paging for it.
 */
export async function attachAlertToIncident(
  env: Env,
  alertId: string,
  incidentId: string,
  by: string,
): Promise<AttachOutcome> {
  const db = new D1Db(env.DB);
  // Still linked to a resolved incident: nothing handles it now, so it may move (#535).
  await releaseStranded(env, alertId);
  if (!(await attachAlert(env, alertId, incidentId, by))) return refusalFor(env, db, alertId, incidentId);

  const alert = (await getAlert(env, alertId)) as AlertRow;
  const sev = alert.severity ? ` (${sevCode(alert.severity)})` : "";

  // On the incident timeline, with the incident's status unchanged.
  const inc = await db.get<{ status: string; channel: string | null }>(
    `SELECT i.status AS status, c.channel AS channel FROM incidents i
       LEFT JOIN incident_channels c ON c.incident_id = i.id WHERE i.id = ?`,
    [incidentId],
  );
  try {
    await db.run(
      "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES (?, ?, ?, ?, ?, 'event')",
      [
        `iu_${crypto.randomUUID()}`,
        incidentId,
        `Alert added to this incident: ${alert.title}${sev}.`,
        inc?.status ?? "investigating",
        new Date().toISOString(),
      ],
    );
  } catch {
    /* non-fatal: the link itself stands */
  }

  // Stop the ladder; ackAlert rewrites the page when it acks.
  const acked = await ackAlert(env, alertId, by, { viaAttach: true }).catch(() => null);
  if (acked?.result !== "acked") {
    const fresh = await getAlert(env, alertId);
    if (fresh) await refreshAlertMessages(env, fresh, await latestAck(db, alertId));
  }

  if (inc?.channel) {
    await notifyIncidentOfAlert(
      env,
      inc.channel,
      `:link: ${ackerLabel(by)} added an alert to this incident: *${escapeMrkdwn(alert.title)}*${sev}. It won't page on-call while this incident is open. If it fires again or recovers, that is noted here.`,
    );
  }
  return { result: "attached", incidentId, channel: inc?.channel ?? null };
}
