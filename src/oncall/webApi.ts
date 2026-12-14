/// <reference types="@cloudflare/workers-types" />
// On-call web section — read model + session-gated actions. See docs/SPEC_ONCALL.md §6.
//
// The web mirror of on-call state: who's on now/next, this week's rotation, and
// the open alerts with their escalation trail. Actions (ack / create-incident /
// override) reuse the SAME service functions the Slack buttons drive
// (ackAlert / promoteAlertToIncident / setOverride), so Slack and web never
// diverge — the exact parity principle the incident command API already follows.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { whoIsOnCall, nextResponder, rotationInfo, type Responder, type Shift } from "./rotation";
import { listOpenAlerts, type AlertRow } from "./alerts";
import { buildEscalationPath, listEscalationEvents, type EscalationPath, type EscalationEventView } from "./escalationPath";

export interface EscalationTrailRow {
  level: number;
  target: string;
  channel: string; // 'slack' | 'sms' | 'voice'
  delivery_status: "delivered" | "failed" | "pending";
  fired_at: string;
  acked_at: string | null;
  acked_by: string | null;
}

export interface OpenAlertView extends AlertRow {
  trail: EscalationTrailRow[];
}

export interface RotationShiftView {
  /** The shift id, so the page can cancel an override from its row (#477). */
  id: string;
  responder: string;
  responder_name: string | null;
  starts_at: string;
  ends_at: string;
  is_override: number;
}

export interface OncallSection {
  now: Responder | null;
  next: Responder | null;
  responders: Responder[];
  upcoming: RotationShiftView[];
  open_alerts: OpenAlertView[];
  // Read-only ladder diagram (derived from config) + cross-alert escalation log.
  path: EscalationPath;
  escalation_events: EscalationEventView[];
  /** Fixed rotation shape, so the page can explain it. */
  rotation: { days: number; tz: string; changeover: string };
}

/** All responders (for the override picker), active first then by sort order. */
async function listResponders(env: Env): Promise<Responder[]> {
  return new D1Db(env.DB).all<Responder>(
    "SELECT id, name, phone, active, sort_order FROM oncall_responders ORDER BY active DESC, sort_order, id",
  );
}

/** Upcoming shifts (now → forward), soonest first, joined to responder names. Cancelled (zero-length) overrides are left out. */
async function listUpcomingShifts(env: Env, limit = 8): Promise<RotationShiftView[]> {
  const nowIso = new Date().toISOString();
  return new D1Db(env.DB).all<RotationShiftView>(
    `SELECT s.id,
            s.responder,
            r.name AS responder_name,
            s.starts_at,
            s.ends_at,
            s.is_override
       FROM oncall_shifts s
       LEFT JOIN oncall_responders r ON r.id = s.responder
      WHERE s.ends_at > ? AND s.ends_at > s.starts_at
      ORDER BY s.starts_at ASC
      LIMIT ?`,
    [nowIso, limit],
  );
}

/** Escalation trails for several alerts in one query (one round trip per alert was slow, #258). */
async function trailsFor(db: D1Db, alertIds: string[]): Promise<Map<string, EscalationTrailRow[]>> {
  const out = new Map<string, EscalationTrailRow[]>();
  if (alertIds.length === 0) return out;
  const rows = await db.all<EscalationTrailRow & { alert_id: string }>(
    `SELECT alert_id, level, target, channel, delivery_status, fired_at, acked_at, acked_by
       FROM oncall_escalations WHERE alert_id IN (${alertIds.map(() => "?").join(",")}) ORDER BY fired_at, level`,
    alertIds,
  );
  for (const r of rows) {
    const { alert_id, ...row } = r;
    const list = out.get(alert_id);
    if (list) list.push(row as EscalationTrailRow);
    else out.set(alert_id, [row as EscalationTrailRow]);
  }
  return out;
}

/** Assemble the full on-call section payload for GET /api/oncall. */
export async function buildOncallSection(env: Env): Promise<OncallSection> {
  const db = new D1Db(env.DB);
  // Independent reads run together: each D1 round trip costs ~100 ms from the Worker.
  const [now, responders, upcoming, alerts, escalation_events] = await Promise.all([
    whoIsOnCall(env),
    listResponders(env),
    listUpcomingShifts(env),
    listOpenAlerts(env),
    listEscalationEvents(env),
  ]);
  const [next, trails] = await Promise.all([
    now ? nextResponder(env, now.id) : Promise.resolve(null),
    trailsFor(db, alerts.map((a) => a.id)),
  ]);
  const open_alerts: OpenAlertView[] = alerts.map((a) => ({ ...a, trail: trails.get(a.id) ?? [] }));
  const path = buildEscalationPath(env);
  return { now, next, responders, upcoming, open_alerts, path, escalation_events, rotation: rotationInfo(env) };
}

export type { Responder, Shift };
