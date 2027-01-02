/// <reference types="@cloudflare/workers-types" />
// On-call escalation ladder. See docs/SPEC_ONCALL.md §3.
//
// Three levels, each firing only if the previous went unacked for
// ONCALL_ACK_TIMEOUT_MIN:
//   L0 primary on-call → L1 next responder + @ONCALL_MANAGER → L2 @channel broadcast.
// Timeout firing is cron-driven (sweepEscalations), not a live timer, so it
// survives restarts. L2 is terminal. Any allow-listed user may ack (stops the ladder).

import type { Env } from "../env";
import { scaledDurationMs } from "../timeScale";
import { auditSystem, recordAudit } from "../audit/log";
import { isIncidentSeverity, isRoutingPath } from "../status/types";
import { D1Db } from "../status/d1";
import type { AlertRow } from "./alerts";
import { alertDescription, getAlert, incidentPathForAlert } from "./alerts";
import {
  PROMOTE_CLAIM_TTL_MS,
  claimPromotion,
  linkPromotedAlert,
  markAlertAcked,
  releaseFromResolvedIncident,
  releasePromotion,
  resolveEndedDrillPages,
} from "./alertStore";
import { cleanPhone } from "./phone";
import { whoIsOnCall, nextResponder, type Responder } from "./rotation";
import { pageAlert, notifyPromotion, recordAlertMessage, refreshAlertMessages } from "./notifier";

const DEFAULT_ACK_TIMEOUT_MIN = 10;
const MAX_LEVEL = 2;

function uid(): string {
  return `esc_${crypto.randomUUID()}`;
}
function nowIso(): string {
  return new Date().toISOString();
}
function ackTimeoutMs(env: Env): number {
  const n = Number(env.ONCALL_ACK_TIMEOUT_MIN);
  return scaledDurationMs(env, (Number.isFinite(n) && n > 0 ? n : DEFAULT_ACK_TIMEOUT_MIN) * 60_000);
}

/**
 * Which Slack channel to page in for an alert: the linked incident's channel if
 * the alert was promoted, else ONCALL_FALLBACK_CHANNEL. Returns null if neither
 * exists (nowhere to page — caller skips rather than erroring).
 */
async function alertsChannel(env: Env, alert: AlertRow): Promise<string | null> {
  if (alert.incident_id) {
    const row = await new D1Db(env.DB).get<{ channel: string }>(
      "SELECT channel FROM incident_channels WHERE incident_id = ?",
      [alert.incident_id],
    );
    if (row?.channel) return row.channel;
  }
  // A drill page only ever lands in its own drill's channel, never the real
  // alerts channel (#317).
  if (alert.is_drill === 1) return null;
  return env.ONCALL_FALLBACK_CHANNEL ?? null;
}

/** Who to page at a given level. L2 has no specific target (broadcast). */
async function targetFor(env: Env, level: number, alert: AlertRow): Promise<Responder | null> {
  if (level >= MAX_LEVEL) return null;
  // A drill page goes to the drill on-call, never the real rotation (#317).
  if (alert.is_drill === 1) {
    const { drillOnCall, drillTurn } = await import("../teams/drill");
    return drillOnCall(env, await drillTurn(env, alert.received_at), level);
  }
  const primary = await whoIsOnCall(env);
  if (level === 0) return primary;
  // Level 1: if on-call changed hands since level 0, the person now on call
  // has not been paged yet, so the page moves on to them (#675). Otherwise the
  // next responder after the primary in rotation order.
  if (!primary) return null;
  const first = await new D1Db(env.DB).get<{ target: string }>(
    "SELECT target FROM oncall_escalations WHERE alert_id = ? AND level = 0 ORDER BY fired_at LIMIT 1",
    [alert.id],
  );
  if (first && first.target !== primary.id) return primary;
  return nextResponder(env, primary.id);
}

async function fireLevel(env: Env, alert: AlertRow, level: number): Promise<void> {
  const channel = await alertsChannel(env, alert);
  if (!channel) return; // nowhere to page; empty-rotation-safe, no error.
  const target = await targetFor(env, level, alert);
  const results = await pageAlert(env, channel, alert, level, target);
  for (const page of results) {
    if (page.channel === "slack" && page.ok && page.provider_sid) {
      await recordAlertMessage(env, alert.id, channel, page.provider_sid);
    }
  }
  const db = new D1Db(env.DB);
  // One row per channel that fired, all stamped with the SAME level and instant
  // so the ladder position is the row's `level` (not row count) and the sweep
  // keys on MAX(level). provider_sid lets a phone ack correlate back to a row.
  const firedAt = nowIso();
  const ladderTarget = level >= MAX_LEVEL ? channel : target?.id ?? channel;
  for (const page of results) {
    await db.run(
      `INSERT INTO oncall_escalations (id, alert_id, level, target, channel, provider_sid, fired_at, delivery_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        uid(),
        alert.id,
        level,
        ladderTarget,
        page.channel,
        page.provider_sid ?? null,
        firedAt,
        page.ok ? "delivered" : "failed",
      ],
    );
  }
  await auditSystem(env, "escalation", "alert.page", { type: "alert", id: alert.id }, {
    level,
    target: ladderTarget,
    delivered: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
  });
  await showPageProgress(env, alert, level, target, results);
}

const DELIVERY_WORD: Record<string, string> = { slack: "Slack message", sms: "text", voice: "call" };

/**
 * Paging visibility (#637), best-effort. On the incident's timeline: the page
 * moving on to the next person, the channel broadcast, nobody on call to page,
 * and failed deliveries. The page messages get their status line rewritten
 * once there is more than one step or a failure, and the pinned card follows.
 */
async function showPageProgress(
  env: Env,
  alert: AlertRow,
  level: number,
  target: Responder | null,
  results: { channel: string; ok: boolean }[],
): Promise<void> {
  try {
    const failed = results.filter((r) => !r.ok).map((r) => DELIVERY_WORD[r.channel] ?? r.channel);
    if (alert.incident_id) {
      const { recordTimelineEvent } = await import("../incidents/store");
      const minutes = Number(env.ONCALL_ACK_TIMEOUT_MIN) > 0 ? Number(env.ONCALL_ACK_TIMEOUT_MIN) : DEFAULT_ACK_TIMEOUT_MIN;
      const lines: string[] = [];
      if (level >= MAX_LEVEL) {
        lines.push(`Page sent to everyone in the channel: nobody acknowledged after ${minutes} min at each step.`);
      } else if (!target) {
        lines.push(level === 0 ? "Page sent, but nobody is on call to page." : "Nobody else is on call to move the page on to.");
      } else if (level > 0) {
        lines.push(`Page moved on to <@${target.id}>: nobody acknowledged after ${minutes} min.`);
      }
      if (failed.length) {
        const to = target ? ` to <@${target.id}>` : "";
        lines.push(`Page${to} not delivered by ${failed.join(" or ")}.`);
      }
      for (const l of lines) await recordTimelineEvent(env, alert.incident_id, l);
    }
    if (level > 0 || failed.length) {
      const fresh = await getAlert(env, alert.id);
      if (fresh) await refreshAlertMessages(env, fresh, await latestAck(new D1Db(env.DB), alert.id));
    }
    if (alert.incident_id) {
      const { refreshDashboard } = await import("../incidents/dashboard");
      await refreshDashboard(env, alert.incident_id);
    }
  } catch {
    /* visibility only: the page itself already went out */
  }
}

/**
 * Fire level 0 for a genuinely-new firing alert. Called from POST /api/alerts
 * when ingestAlert returns result:'created'.
 */
export async function escalateNew(env: Env, alert: AlertRow): Promise<void> {
  await fireLevel(env, alert, 0);
}

interface LatestEsc {
  alert_id: string;
  level: number;
  fired_at: string;
  acked_any: number;
}

/**
 * Cron sweep: for each firing alert, look at its CURRENT ladder level (the max
 * level any escalation row reached). If no row at that level is acked and the
 * level's most recent page is older than the ack timeout, fire the next level
 * (up to L2, which is terminal). Keying on level (not row count) keeps this
 * correct now that one level can have several rows — Slack + SMS + voice.
 */
export async function sweepEscalations(
  env: Env,
  now: Date = new Date(),
): Promise<{ escalated: number }> {
  const db = new D1Db(env.DB);
  // A drill page ends with its drill: once that is resolved (or purged), close
  // the page, acked or not, so it stops climbing and leaves the open list (#317).
  await resolveEndedDrillPages(env);
  // Per still-firing alert: its max level, the newest fired_at AT that level,
  // and whether ANY row at that level has been acked.
  const rows = await db.all<LatestEsc>(
    `SELECT e.alert_id,
            e.level,
            MAX(e.fired_at) AS fired_at,
            MAX(CASE WHEN e.acked_at IS NOT NULL THEN 1 ELSE 0 END) AS acked_any
       FROM oncall_escalations e
       JOIN oncall_alerts a ON a.id = e.alert_id
      WHERE a.status = 'firing'
        AND e.level = (
          SELECT MAX(e2.level) FROM oncall_escalations e2 WHERE e2.alert_id = e.alert_id
        )
      GROUP BY e.alert_id, e.level`,
  );
  const cutoff = now.getTime() - ackTimeoutMs(env);
  let escalated = 0;
  for (const r of rows) {
    if (r.acked_any) continue; // acked → ladder stopped
    if (r.level >= MAX_LEVEL) continue; // L2 is terminal
    if (new Date(r.fired_at).getTime() > cutoff) continue; // not timed out yet
    const alert = await getAlert(env, r.alert_id);
    if (!alert || alert.status !== "firing") continue;
    await fireLevel(env, alert, r.level + 1);
    escalated++;
  }
  return { escalated };
}

/**
 * Promote an alert to a full incident (button-only, never automatic). Declares
 * an incident from the alert and links it back, so subsequent pages for this
 * alert route to the incident's channel. Idempotent: if already linked, no-op.
 */
export async function promoteAlertToIncident(
  env: Env,
  alertId: string,
  /** Who clicked Create incident (Slack id or `web:` id): becomes the declarer. */
  promotedBy?: string,
): Promise<{ incidentId: string } | null> {
  // An alert still linked to a resolved incident is handled by nobody (#535):
  // unlink it so Create incident opens a new incident instead of returning
  // the resolved one.
  const released = await releaseFromResolvedIncident(env, alertId);
  if (released) {
    await auditSystem(env, "promotion", "alert.release_resolved", { type: "alert", id: alertId }, { incident_id: released });
  }
  const alert = await getAlert(env, alertId);
  if (!alert) return null;
  if (alert.incident_id) return { incidentId: alert.incident_id };

  // Claim the promotion atomically. Of several clicks arriving together, one
  // wins and declares; the others wait for its incident and return that.
  // A claim older than PROMOTE_CLAIM_TTL_MS is abandoned (the isolate died
  // between claim and link) and can be re-taken.
  const db = new D1Db(env.DB);
  if (!(await claimPromotion(env, alertId))) return waitForPromotion(env, alertId);

  // Capture the channel the alert was PAGING in before we link it (once linked,
  // alertsChannel() would resolve to the new incident channel instead).
  const pagingChannel = await alertsChannel(env, alert);

  let incidentId: string;
  let channelId: string | null;
  try {
    const { declareIncident } = await import("../incidents/commands");
    ({ incidentId, channelId } = await declareIncident(
      env,
      alert.title,
      alertDescription(alert.body),
      (alert.severity as never) ?? undefined,
      incidentPathForAlert(alert), // the alert's route (and source) picks the incident's path (#498)
      { declaredBy: promotedBy },
    ));
  } catch (e) {
    // Release the claim so someone can try again.
    await releasePromotion(env, alertId);
    throw e;
  }
  // The declare can outlast the claim TTL, and an Add to open incident pick can
  // land in that window (#432). Never overwrite that link: report the incident
  // the alert is already in. The incident just declared stays, as declared.
  const link = await linkPromotedAlert(env, alertId, incidentId);
  if (!link.linked) {
    await auditSystem(env, "promotion", "alert.promote_superseded", { type: "alert", id: alertId }, {
      declared: incidentId,
      linked_to: link.incidentId,
    });
    return link.incidentId ? { incidentId: link.incidentId } : null;
  }

  // The incident's declare record (#460): who clicked Create incident and what
  // it opened as, so the post-mortem and web timeline tell how it started
  // instead of reading the incident's current severity as its declared one.
  await auditPromotedDeclare(env, alert, incidentId, promotedBy);

  // Rewrite the page itself: link the incident, drop Create incident (#185).
  const linked = await getAlert(env, alertId);
  if (linked) await refreshAlertMessages(env, linked, await latestAck(db, alertId));

  // Post the incident channel link back into the paging channel so responders
  // watching the alert can jump straight into the incident. (§5)
  if (pagingChannel && pagingChannel !== channelId) {
    await notifyPromotion(env, pagingChannel, channelId, incidentId);
  }
  return { incidentId };
}

/**
 * Write the `incident.declare` audit row for an incident opened from an alert.
 * Severity and route are what the incident opened at (read back from D1), else
 * what the alert asked for. Best-effort, like every audit write.
 */
async function auditPromotedDeclare(
  env: Env,
  alert: AlertRow,
  incidentId: string,
  promotedBy: string | undefined,
): Promise<void> {
  const opened = await new D1Db(env.DB)
    .get<{ severity: string | null; routing_path: string | null }>(
      "SELECT severity, routing_path FROM incidents WHERE id = ?",
      [incidentId],
    )
    .catch(() => null);
  const severity = isIncidentSeverity(opened?.severity) ? opened.severity : isIncidentSeverity(alert.severity) ? alert.severity : null;
  const routing_path = isRoutingPath(opened?.routing_path) ? opened.routing_path : incidentPathForAlert(alert);
  const web = promotedBy?.startsWith("web:");
  await recordAudit(env, {
    actor: !promotedBy ? "system:promotion" : web ? promotedBy : `slack:${promotedBy}`,
    action: "incident.declare",
    target_type: "incident",
    target_id: incidentId,
    detail: { name: alert.title, severity, routing_path, via: "alert", alert_id: alert.id, alert_source: alert.source },
    source: !promotedBy ? "system" : web ? "web" : "slack",
  });
}

/**
 * True when an alert recovered before anyone promoted it. A late Create
 * incident click on it is refused with a hint instead (issue #167).
 */
export function isRecoveredUnpromoted(alert: AlertRow | null): boolean {
  return !!alert && alert.status === "resolved" && !alert.incident_id;
}

export { PROMOTE_CLAIM_TTL_MS };

/** A concurrent promotion is in flight: wait (briefly) for its incident id. */
async function waitForPromotion(env: Env, alertId: string): Promise<{ incidentId: string } | null> {
  for (let i = 0; i < 20; i++) {
    const a = await getAlert(env, alertId);
    if (a?.incident_id) return { incidentId: a.incident_id };
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

export type AckOutcome =
  | { result: "acked"; alertId: string; title?: string; stillFiring?: string[] }
  | { result: "ignored"; reason: "no_open_escalation" | "already_acked" | "alert_recovered" };

/**
 * Acknowledge an alert: stamp every unacked escalation row at the CURRENT ladder
 * level, set the alert to 'ack', stop the ladder. Any allow-listed user may ack.
 * Idempotent — a second ack (once already acked at the top level) no-ops.
 * An alert that already recovered has nothing to acknowledge, so it is refused
 * like Create incident on it (#533).
 */
export async function ackAlert(
  env: Env,
  alertId: string,
  userId: string,
  /** viaAttach: the ack is part of adding the alert to an incident, which says so itself (#637, #639). */
  opts: { viaAttach?: boolean } = {},
): Promise<AckOutcome> {
  const db = new D1Db(env.DB);
  const alert = await getAlert(env, alertId);
  if (alert?.status === "resolved") return { result: "ignored", reason: "alert_recovered" };
  const top = await db.get<{ level: number }>(
    "SELECT MAX(level) AS level FROM oncall_escalations WHERE alert_id = ?",
    [alertId],
  );
  if (top?.level === null || top?.level === undefined) {
    return { result: "ignored", reason: "no_open_escalation" };
  }
  const already = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM oncall_escalations WHERE alert_id = ? AND level = ? AND acked_at IS NOT NULL",
    [alertId, top.level],
  );
  if ((already?.n ?? 0) > 0) return { result: "ignored", reason: "already_acked" };

  await db.run(
    "UPDATE oncall_escalations SET acked_at = ?, acked_by = ? WHERE alert_id = ? AND level = ? AND acked_at IS NULL",
    [nowIso(), userId, alertId, top.level],
  );
  await markAlertAcked(env, alertId);

  // Show the ack on the page itself so nobody else acks it again (#185).
  const acked = await getAlert(env, alertId);
  if (acked) await refreshAlertMessages(env, acked, await latestAck(db, alertId));
  // On the incident's timeline and card too (#637, #639). Acknowledging never makes anyone the lead.
  if (acked?.incident_id) {
    try {
      // An attach acks it as part of adding it, and says so itself.
      if (!opts.viaAttach) {
        const { recordTimelineEvent } = await import("../incidents/store");
        const { ackerLabel } = await import("./notifier");
        const by = ackerLabel(userId);
        await recordTimelineEvent(env, acked.incident_id, by === "phone" ? "Page acknowledged by phone." : `${by} acknowledged the page.`);
      }
      const { refreshDashboard } = await import("../incidents/dashboard");
      await refreshDashboard(env, acked.incident_id);
    } catch {
      /* best-effort */
    }
  }
  return { result: "acked", alertId };
}

/** The most recent ack recorded on an alert's ladder, if any. */
export async function latestAck(db: D1Db, alertId: string): Promise<{ by: string; at: string } | null> {
  const row = await db.get<{ acked_by: string | null; acked_at: string | null }>(
    "SELECT acked_by, acked_at FROM oncall_escalations WHERE alert_id = ? AND acked_at IS NOT NULL ORDER BY acked_at DESC LIMIT 1",
    [alertId],
  );
  return row?.acked_at ? { by: row.acked_by ?? "someone", at: row.acked_at } : null;
}

/**
 * Phone ack via Twilio voice (press 1): correlate a Call SID back to its
 * escalation row, then ack the owning alert. Same terminal effect as the Slack
 * button — only the entry point differs (§3a).
 */
export async function ackAlertByProviderSid(
  env: Env,
  providerSid: string,
): Promise<AckOutcome> {
  const row = await new D1Db(env.DB).get<{ alert_id: string }>(
    "SELECT alert_id FROM oncall_escalations WHERE provider_sid = ? LIMIT 1",
    [providerSid],
  );
  if (!row) return { result: "ignored", reason: "no_open_escalation" };
  return ackAlert(env, row.alert_id, `twilio:${providerSid}`);
}

/**
 * Slack ack via a ✅ reaction on a page message: the page's message ts is stored
 * as the Slack row's provider_sid, so the reaction correlates back to its alert.
 * Same terminal effect as the Ack button.
 */
export async function ackAlertBySlackMessage(
  env: Env,
  messageTs: string,
  userId: string,
): Promise<AckOutcome & { alertId?: string }> {
  const row = await new D1Db(env.DB).get<{ alert_id: string }>(
    "SELECT alert_id FROM oncall_escalations WHERE channel = 'slack' AND provider_sid = ? LIMIT 1",
    [messageTs],
  );
  if (!row) return { result: "ignored", reason: "no_open_escalation" };
  const out = await ackAlert(env, row.alert_id, userId);
  return { ...out, alertId: row.alert_id };
}

/**
 * Phone ack via Twilio SMS (reply Y/ACK): match the sender's E.164 number to a
 * responder, find their most recent firing alert paged to them, and ack it.
 */
export async function ackAlertByPhone(
  env: Env,
  fromPhone: string,
): Promise<AckOutcome> {
  const db = new D1Db(env.DB);
  // Numbers saved before the rotation checked them may still hold spaces, so
  // compare them cleaned (#747). An exact match wins.
  const withPhone = await db.all<{ id: string; phone: string }>(
    "SELECT id, phone FROM oncall_responders WHERE phone IS NOT NULL AND phone != ''",
  );
  const responder = withPhone.find((r) => r.phone === fromPhone) ?? withPhone.find((r) => cleanPhone(r.phone) === fromPhone);
  if (!responder) return { result: "ignored", reason: "no_open_escalation" };
  // Newest firing alert whose ladder targeted this responder.
  const esc = await db.get<{ alert_id: string }>(
    `SELECT e.alert_id
       FROM oncall_escalations e
       JOIN oncall_alerts a ON a.id = e.alert_id
      WHERE e.target = ? AND a.status = 'firing'
      ORDER BY e.fired_at DESC LIMIT 1`,
    [responder.id],
  );
  if (!esc) return { result: "ignored", reason: "no_open_escalation" };
  const out = await ackAlert(env, esc.alert_id, responder.id);
  if (out.result !== "acked") return out;
  // One Y acknowledges one alert, so say which one and name any still paging
  // this person (#800).
  const title = await db.get<{ title: string }>("SELECT title FROM oncall_alerts WHERE id = ?", [esc.alert_id]);
  const others = await db.all<{ title: string }>(
    `SELECT a.title AS title
       FROM oncall_alerts a
      WHERE a.status = 'firing' AND a.id != ?
        AND EXISTS (SELECT 1 FROM oncall_escalations e WHERE e.alert_id = a.id AND e.target = ?)
      ORDER BY (SELECT MAX(e.fired_at) FROM oncall_escalations e WHERE e.alert_id = a.id AND e.target = ?) DESC`,
    [esc.alert_id, responder.id, responder.id],
  );
  return { ...out, title: title?.title ?? "", stillFiring: others.map((o) => o.title) };
}
