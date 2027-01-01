/// <reference types="@cloudflare/workers-types" />
// The one owner of writes to `oncall_alerts` (#432). Every UPDATE, INSERT or
// DELETE on that table lives here, as a named function, so the guard each
// write needs (open-dedup check, claim TTL, "still unlinked") sits next to the
// statement instead of being re-written at each call site.
// test/architecture.test.ts enforces it, like the incident store (#417).
//
// Reads stay with their callers (src/oncall/alerts.ts getAlert, openByDedup…).

import type { Env } from "../env";
import type { AlertRoute } from "./alerts";

/** A Create incident claim older than this is abandoned (the isolate died) and can be re-taken. */
export const PROMOTE_CLAIM_TTL_MS = 2 * 60_000;

function changed(res: D1Result): boolean {
  return (res.meta?.changes ?? 0) > 0;
}

// ── Ingest ─────────────────────────────────────────────────────────────────

export interface NewAlert {
  id: string;
  source: string;
  dedupKey: string | null;
  title: string;
  body: string | null;
  severity: string | null;
  route: AlertRoute;
  receivedAt: string;
}

/**
 * Insert a new firing alert, unless an open alert with the same dedup_key
 * already exists (one statement, so of N concurrent deliveries one wins; #152).
 * True when this call inserted it.
 */
export async function insertFiringAlert(env: Env, a: NewAlert): Promise<boolean> {
  const res = await env.DB.prepare(
    `INSERT INTO oncall_alerts (id, source, dedup_key, title, body, severity, status, route, received_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'firing', ?7, ?8
      WHERE ?3 IS NULL OR NOT EXISTS (
        SELECT 1 FROM oncall_alerts WHERE dedup_key = ?3 AND status IN ('firing','ack')
      )`,
  )
    .bind(a.id, a.source, a.dedupKey, a.title, a.body, a.severity, a.route, a.receivedAt)
    .run();
  return changed(res);
}

export interface LinkedPage {
  id: string;
  /** 'lead_unclaimed' or 'drill'. */
  source: string;
  title: string;
  body: string;
  severity: string | null;
  receivedAt: string;
  incidentId: string;
  attachedBy: string | null;
  isDrill: boolean;
}

/** Insert a page that belongs to an incident from the start (lead-unclaimed page, drill page). */
export async function insertIncidentPage(env: Env, p: LinkedPage): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO oncall_alerts (id, source, dedup_key, title, body, severity, status, route, received_at, incident_id, attached_by, is_drill)
     VALUES (?, ?, NULL, ?, ?, ?, 'firing', 'internal', ?, ?, ?, ?)`,
  )
    .bind(p.id, p.source, p.title, p.body, p.severity, p.receivedAt, p.incidentId, p.attachedBy, p.isDrill ? 1 : 0)
    .run();
}

/**
 * Count a genuine re-fire: only when the last firing is at least `cutoffIso`
 * old, so duplicate deliveries arriving together never count (#187).
 */
export async function recordRefire(
  env: Env,
  alertId: string,
  nowIso: string,
  cutoffIso: string,
  worse?: { severity?: string; title: string; body?: string },
): Promise<boolean> {
  // A re-fire that reports a higher severity (sev1 < sev3) also takes the new
  // title and body (#780). A lower or missing severity never changes the alert.
  const sev = worse?.severity ?? null;
  const res = await env.DB.prepare(
    `UPDATE oncall_alerts SET refire_count = refire_count + 1, last_fired_at = ?1,
            title = CASE WHEN ?4 IS NOT NULL AND (severity IS NULL OR ?4 < severity) THEN ?5 ELSE title END,
            body = CASE WHEN ?4 IS NOT NULL AND (severity IS NULL OR ?4 < severity) THEN COALESCE(?6, body) ELSE body END,
            severity = CASE WHEN ?4 IS NOT NULL AND (severity IS NULL OR ?4 < severity) THEN ?4 ELSE severity END
      WHERE id = ?2 AND COALESCE(last_fired_at, received_at) <= ?3`,
  )
    .bind(nowIso, alertId, cutoffIso, sev, worse?.title ?? "", worse?.body ?? null)
    .run();
  return changed(res);
}

/** What an alert says: replaced when its source reports a different status (#676). */
export interface AlertContent {
  title: string;
  body: string;
  severity: string;
}

/**
 * Replace what an open alert says, only if it says something else now. Of two
 * checks arriving together with the same new status, one wins (#676).
 */
export async function updateOpenAlertContent(env: Env, alertId: string, c: AlertContent): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE oncall_alerts SET title = ?1, body = ?2, severity = ?3
      WHERE id = ?4 AND status IN ('firing','ack')
        AND (title IS NOT ?1 OR body IS NOT ?2 OR severity IS NOT ?3)`,
  )
    .bind(c.title, c.body, c.severity, alertId)
    .run();
  return changed(res);
}

/**
 * Reopen a recovered alert whose incident is still open, counting the new
 * firing. Refused while another alert with the same dedup_key is open, so of
 * two checks arriving together one wins (#676).
 */
export async function reopenLinkedAlert(env: Env, alertId: string, c: AlertContent, nowIso: string): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE oncall_alerts
        SET status = 'firing', title = ?1, body = ?2, severity = ?3, refire_count = refire_count + 1, last_fired_at = ?4
      WHERE id = ?5 AND status = 'resolved'
        AND EXISTS (SELECT 1 FROM incidents i WHERE i.id = oncall_alerts.incident_id AND i.status != 'resolved')
        AND NOT EXISTS (
          SELECT 1 FROM oncall_alerts o WHERE o.dedup_key = oncall_alerts.dedup_key AND o.status IN ('firing','ack')
        )`,
  )
    .bind(c.title, c.body, c.severity, nowIso, alertId)
    .run();
  return changed(res);
}

// ── Ack and resolve ────────────────────────────────────────────────────────

/** Close an open alert. Conditional, so two recoveries arriving together close it once. */
export async function resolveOpenAlert(env: Env, alertId: string): Promise<boolean> {
  const res = await env.DB.prepare("UPDATE oncall_alerts SET status = 'resolved' WHERE id = ? AND status IN ('firing','ack')")
    .bind(alertId)
    .run();
  return changed(res);
}

/** Mark a firing alert acked (an acked or resolved one is left alone). */
export async function markAlertAcked(env: Env, alertId: string): Promise<void> {
  await env.DB.prepare("UPDATE oncall_alerts SET status = 'ack' WHERE id = ? AND status = 'firing'").bind(alertId).run();
}

/** A drill page ends with its drill: close every drill page whose drill is resolved or gone (#317). */
export async function resolveEndedDrillPages(env: Env): Promise<void> {
  await env.DB.prepare(
    `UPDATE oncall_alerts SET status = 'resolved'
      WHERE is_drill = 1 AND status IN ('firing', 'ack')
        AND (incident_id IS NULL OR incident_id IN (SELECT id FROM incidents WHERE status = 'resolved'))`,
  ).run();
}

/**
 * Close lead-unclaimed pages whose incident no longer needs an Engineering
 * Lead (#414). `needsLead` is a SQL condition on `incidents i`, owned by
 * src/incidents/leadPage.ts.
 */
export async function resolveLeadPagesNoLongerNeeded(env: Env, needsLead: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE oncall_alerts SET status = 'resolved'
      WHERE source = 'lead_unclaimed' AND status = 'firing'
        AND (incident_id IS NULL
          OR incident_id NOT IN (SELECT i.id FROM incidents i WHERE ${needsLead}))`,
  ).run();
}

// ── Stranded alerts (linked to a resolved incident, #535) ──────────────────
//
// An alert promoted or added to an incident stays open until its source
// recovers. Once that incident is resolved, nothing is handling the alert any
// more: it must not keep re-fires quiet or refuse Add / Create incident.

/** SQL condition: the alert's linked incident is resolved (or gone). */
const LINKED_INCIDENT_OVER =
  "incident_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM incidents WHERE id = oncall_alerts.incident_id AND status != 'resolved')";

/**
 * Unlink an open alert from its incident if that incident is resolved (or
 * gone), so Add to open incident and Create incident can act on it. Returns
 * the incident it was released from, or null when nothing changed.
 */
export async function releaseFromResolvedIncident(env: Env, alertId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT incident_id FROM oncall_alerts WHERE id = ? AND status IN ('firing','ack') AND ${LINKED_INCIDENT_OVER}`,
  )
    .bind(alertId)
    .first<{ incident_id: string }>();
  if (!row) return null;
  const res = await env.DB.prepare(
    "UPDATE oncall_alerts SET incident_id = NULL, attached_by = NULL, promote_claimed_at = NULL WHERE id = ? AND incident_id = ?",
  )
    .bind(alertId, row.incident_id)
    .run();
  return changed(res) ? row.incident_id : null;
}

/**
 * Close the open alerts for a dedup_key whose incident is resolved, so a
 * genuine re-fire (last firing at least `cutoffIso` old) opens a fresh alert
 * that pages. The closed rows keep their incident link as history. Returns
 * the ids closed.
 */
export async function closeStrandedAlerts(env: Env, dedupKey: string, cutoffIso: string): Promise<{ id: string; incident_id: string }[]> {
  const rows = await env.DB.prepare(
    `SELECT id, incident_id FROM oncall_alerts
      WHERE dedup_key = ? AND status IN ('firing','ack') AND ${LINKED_INCIDENT_OVER}
        AND COALESCE(last_fired_at, received_at) <= ?`,
  )
    .bind(dedupKey, cutoffIso)
    .all<{ id: string; incident_id: string }>();
  const closed: { id: string; incident_id: string }[] = [];
  for (const r of rows.results ?? []) {
    const res = await env.DB.prepare("UPDATE oncall_alerts SET status = 'resolved' WHERE id = ? AND status IN ('firing','ack')")
      .bind(r.id)
      .run();
    if (changed(res)) closed.push(r);
  }
  return closed;
}

// ── Promote (Create incident) ──────────────────────────────────────────────

/** Take the Create incident claim on an unlinked alert. Of several clicks, one wins. */
export async function claimPromotion(env: Env, alertId: string, now: number = Date.now()): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE oncall_alerts SET promote_claimed_at = ? WHERE id = ? AND incident_id IS NULL AND (promote_claimed_at IS NULL OR promote_claimed_at < ?)",
  )
    .bind(new Date(now).toISOString(), alertId, new Date(now - PROMOTE_CLAIM_TTL_MS).toISOString())
    .run();
  return changed(res);
}

/** Give the claim back (the declare failed) so someone can try again. */
export async function releasePromotion(env: Env, alertId: string): Promise<void> {
  await env.DB.prepare("UPDATE oncall_alerts SET promote_claimed_at = NULL WHERE id = ? AND incident_id IS NULL").bind(alertId).run();
}

/**
 * Link a promoted alert to the incident it was promoted to, unless it was
 * linked elsewhere in the meantime (an Add to open incident pick after the
 * claim expired). A link already in place is never overwritten; the incident
 * it points at is returned instead.
 */
export async function linkPromotedAlert(
  env: Env,
  alertId: string,
  incidentId: string,
): Promise<{ linked: true } | { linked: false; incidentId: string | null }> {
  const res = await env.DB.prepare(
    "UPDATE oncall_alerts SET incident_id = ? WHERE id = ? AND (incident_id IS NULL OR incident_id = ?)",
  )
    .bind(incidentId, alertId, incidentId)
    .run();
  if (changed(res)) return { linked: true };
  const row = await env.DB.prepare("SELECT incident_id FROM oncall_alerts WHERE id = ?")
    .bind(alertId)
    .first<{ incident_id: string | null }>();
  return { linked: false, incidentId: row?.incident_id ?? null };
}

// ── Attach (Add to open incident) ──────────────────────────────────────────

/**
 * Link an open, unlinked alert to an open incident, unless a Create incident
 * claim is in flight. One statement, so two people picking different incidents
 * link it once (#227).
 */
export async function attachAlert(
  env: Env,
  alertId: string,
  incidentId: string,
  by: string,
  now: number = Date.now(),
): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE oncall_alerts SET incident_id = ?1, attached_by = ?2
      WHERE id = ?3 AND incident_id IS NULL AND status IN ('firing','ack')
        AND (promote_claimed_at IS NULL OR promote_claimed_at < ?4)
        AND EXISTS (SELECT 1 FROM incidents WHERE id = ?1 AND status != 'resolved')`,
  )
    .bind(incidentId, by, alertId, new Date(now - PROMOTE_CLAIM_TTL_MS).toISOString())
    .run();
  return changed(res);
}

// ── Purge ──────────────────────────────────────────────────────────────────

/**
 * Statement (for a purge batch) that unlinks every alert from an incident
 * about to be deleted. The alerts keep their own row and history.
 */
export function unlinkAlertsStatement(env: Env, incidentId: string): D1PreparedStatement {
  return env.DB.prepare("UPDATE oncall_alerts SET incident_id = NULL, attached_by = NULL WHERE incident_id = ?").bind(incidentId);
}
