/// <reference types="@cloudflare/workers-types" />
// On-call alert ingestion. See docs/SPEC_ONCALL.md §4.
//
// One generic HTTP source: monitoring tools (Datadog/Grafana/Alertmanager) POST
// a signed JSON body. This slice persists, dedups by key, and auto-resolves on
// recovery. Escalation (paging the on-call) is wired in slice 3 — ingestAlert
// returns the outcome so the caller/sweep can act on a genuinely new firing.

import { sevCode } from "../status/severityScheme";
import type { Env } from "../env";
import { auditSystem } from "../audit/log";
import { D1Db } from "../status/d1";
import type { RoutingPath } from "../status/types";
import { escapeMrkdwn } from "../slack/escape";
import { closeStrandedAlerts, insertFiringAlert, recordRefire, resolveOpenAlert } from "./alertStore";

export interface AlertInput {
  title: string;
  body?: string;
  severity?: string;
  dedup_key?: string;
  status?: "firing" | "resolved";
  source?: string;
  route?: AlertRoute;
}

/** Where an alert routes (mirrors incidents.routing_path). See oncall/routing.ts. */
export type AlertRoute = "internal" | "external";

/**
 * The routing path an incident opened from this alert takes (#498). An
 * external-routed alert is a partner's problem ("Partner outage") unless it is a
 * customer's Zendesk ticket: that says only that a customer reported something,
 * so it opens Support-led as Minor ("support") without claiming a cause.
 * SEV1/SEV2 still get a Full response either way (responseFor).
 */
export function incidentPathForAlert(alert: { route: string; source?: string | null }): RoutingPath {
  if (alert.route !== "external") return "internal";
  return alert.source === "zendesk" ? "support" : "external";
}

export interface AlertRow {
  id: string;
  source: string;
  dedup_key: string | null;
  title: string;
  body: string | null;
  severity: string | null;
  status: "firing" | "ack" | "resolved";
  incident_id: string | null;
  route: AlertRoute;
  received_at: string;
  /** Genuine re-fires folded into this alert (duplicate deliveries excluded). #187 */
  refire_count?: number;
  last_fired_at?: string | null;
  /** Who attached this alert to an already-open incident (#227). Null when unlinked or promoted. */
  attached_by?: string | null;
  /** 1 for a drill page (#317): the ladder pages the drill on-call, never the real rotation. */
  is_drill?: number | null;
}

/** "The alert that started this incident" or, for an attached one (#227), "An alert attached to this incident". */
function alertRole(attached: boolean): string {
  return attached ? "An alert attached to this incident" : "The alert that started this incident";
}

/**
 * Deliveries of the same dedup_key closer together than this are one firing
 * sent more than once (webhook retries, a tool posting to two endpoints), not
 * a re-fire (#187).
 */
export const DUPLICATE_DELIVERY_MS = 10_000;

/**
 * The alert's own description, without the "↻ re-fired at …" lines older code
 * appended to the body (#187). Safe on bodies that never had them.
 */
export function alertDescription(body: string | null | undefined): string | undefined {
  if (!body) return undefined;
  const clean = body
    .split("\n")
    .filter((l) => !/^\s*↻ re-fired at \S+\s*$/.test(l))
    .join("\n")
    .trim();
  return clean || undefined;
}

/**
 * Longest alert description (after mrkdwn escaping) we put in a Slack message
 * (#408). Slack refuses a section block over 3,000 characters and the send
 * fails outright, so a long body (stack trace, query output) would post
 * nothing at all. This leaves room for the title line and the footer.
 */
export const MAX_SLACK_ALERT_DESCRIPTION = 2500;

/**
 * The alert's description, escaped for mrkdwn and capped for a Slack section
 * block (#408). Empty when there is none. The stored alert keeps the full body.
 * Capped after escaping so `&amp;` and friends count, and never cut mid-entity.
 */
export function slackAlertDescription(body: string | null | undefined): string {
  const description = alertDescription(body);
  if (!description) return "";
  const escaped = escapeMrkdwn(description);
  const chars = Array.from(escaped);
  if (chars.length <= MAX_SLACK_ALERT_DESCRIPTION) return escaped;
  const cut = chars
    .slice(0, MAX_SLACK_ALERT_DESCRIPTION - 1)
    .join("")
    .replace(/&[a-z]{0,3}$/, "") // a half-kept &amp; / &lt; / &gt;
    .trimEnd();
  return `${cut}…`;
}

export type IngestOutcome =
  | { result: "created"; alert: AlertRow } // genuinely new firing → slice 3 pages
  | { result: "deduped"; alert: AlertRow } // folded into an existing open alert
  | { result: "linked"; incident_id: string } // re-fired while its promoted incident is open: noted there, no page
  | { result: "resolved"; count: number } // recovery closed matching open alerts
  | { result: "noop" }; // resolved with nothing open to close

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}
function nowIso(): string {
  return new Date().toISOString();
}

async function openByDedup(
  db: D1Db,
  dedupKey: string,
): Promise<AlertRow[]> {
  return db.all<AlertRow>(
    "SELECT * FROM oncall_alerts WHERE dedup_key = ? AND status IN ('firing','ack') ORDER BY received_at",
    [dedupKey],
  );
}

/**
 * The open (unresolved) incident an alert with this dedup_key was promoted to,
 * if any, with its Slack channel. While it is open, the signal belongs to that
 * incident: a re-fire is noted there instead of paging again (issue #166).
 */
async function openIncidentForKey(
  db: D1Db,
  dedupKey: string,
): Promise<{ incident_id: string; channel: string | null; attached_by: string | null } | null> {
  return db.get<{ incident_id: string; channel: string | null; attached_by: string | null }>(
    `SELECT a.incident_id AS incident_id, c.channel AS channel, a.attached_by AS attached_by
       FROM oncall_alerts a
       JOIN incidents i ON i.id = a.incident_id
       LEFT JOIN incident_channels c ON c.incident_id = i.id
      WHERE a.dedup_key = ? AND i.status != 'resolved'
      ORDER BY a.received_at DESC LIMIT 1`,
    [dedupKey],
  );
}

/**
 * Post ":repeat: fired again" in the channel of the incident an alert was
 * promoted to, if that incident is still open (#166, #183). Returns false when
 * the incident is already resolved (nothing to tell).
 */
export async function noteRefireInIncident(
  env: Env,
  db: D1Db,
  incidentId: string,
  input: AlertInput,
  dedupKey: string,
  attached = false,
  nowSeverity: string | null = null,
): Promise<boolean> {
  const inc = await db.get<{ channel: string | null }>(
    `SELECT c.channel AS channel FROM incidents i
       LEFT JOIN incident_channels c ON c.incident_id = i.id
      WHERE i.id = ? AND i.status != 'resolved'`,
    [incidentId],
  );
  if (!inc) return false;
  if (inc.channel) {
    const { notifyIncidentOfAlert } = await import("./notifier");
    await notifyIncidentOfAlert(
      env,
      inc.channel,
      `:repeat: ${alertRole(attached)} fired again: *${escapeMrkdwn(input.title)}*${nowSeverity ? ` and is now ${sevCode(nowSeverity)}. This incident's severity has not been changed` : ""}. Not paging on-call while this incident is open.`,
    );
  }
  await auditSystem(env, input.source ?? "http", "alert.refire_linked", { type: "incident", id: incidentId }, { dedup_key: dedupKey });
  return true;
}

/**
 * Fold a repeat firing into an existing open alert (records the flap, no page).
 * The body is left alone (#187): a genuine re-fire bumps refire_count and
 * last_fired_at; a duplicate delivery within DUPLICATE_DELIVERY_MS of the last
 * firing changes nothing. The conditional UPDATE makes that call atomic, so of
 * N copies arriving together none counts as a re-fire.
 */
async function foldInto(
  env: Env,
  db: D1Db,
  primary: AlertRow,
  input?: AlertInput,
): Promise<{ outcome: IngestOutcome; refired: boolean }> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - DUPLICATE_DELIVERY_MS).toISOString();
  const refired = await recordRefire(
    env,
    primary.id,
    now.toISOString(),
    cutoff,
    input ? { severity: input.severity, title: input.title, body: input.body } : undefined,
  );
  const refreshed = await db.get<AlertRow>(
    "SELECT * FROM oncall_alerts WHERE id = ?",
    [primary.id],
  );
  return { outcome: { result: "deduped", alert: refreshed! }, refired };
}

/** Show the alert's current title, severity and re-fire count on its Slack page. Best-effort. */
export async function refreshPage(env: Env, db: D1Db, alert: AlertRow): Promise<void> {
  try {
    const { refreshAlertMessages } = await import("./notifier");
    const { latestAck } = await import("./escalation");
    await refreshAlertMessages(env, alert, await latestAck(db, alert.id));
  } catch {
    /* non-fatal */
  }
}

/**
 * Ingest one alert.
 * - status:"resolved" → close every matching open alert by dedup_key (recovery),
 *   rewrite their Slack messages to "Recovered", and note it in any open
 *   incident they were promoted to.
 * - status:"firing" (default):
 *     - if an open alert with the same dedup_key exists → dedup (append a note);
 *       if that alert was promoted to a still-open incident, also note the
 *       re-fire in the incident channel and return "linked" (#183),
 *     - else if an open incident was promoted from this dedup_key → note the
 *       re-fire in its channel, no new alert and no page,
 *     - else create a new firing alert (the caller/sweep escalates it in slice 3).
 * A firing alert with no dedup_key is always treated as new.
 *
 * Duplicate deliveries arriving together (webhook retries) must open ONE alert:
 * the insert is conditional on no open alert with the same dedup_key, in a
 * single statement, so of N concurrent requests exactly one creates and the
 * rest fold into it (issue #152).
 */
export const MAX_ALERT_TITLE = 200;

/** Known severity hints; anything else is dropped rather than shown as sent. */
export function normaliseAlertSeverity(s: string | undefined | null): string | undefined {
  const v = s?.trim().toLowerCase();
  return v && /^sev[1-4]$/.test(v) ? v : undefined;
}

/** Cap a title so a noisy source can't flood a page, SMS or voice call. */
export function capAlertTitle(t: string): string {
  const chars = Array.from(t);
  return chars.length > MAX_ALERT_TITLE ? chars.slice(0, MAX_ALERT_TITLE - 1).join("").trimEnd() + "…" : t;
}

export async function ingestAlert(
  env: Env,
  rawInput: AlertInput,
): Promise<IngestOutcome> {
  const input: AlertInput = {
    ...rawInput,
    title: capAlertTitle(rawInput.title),
    severity: normaliseAlertSeverity(rawInput.severity),
  };
  const db = new D1Db(env.DB);
  const status = input.status ?? "firing";
  const dedupKey = input.dedup_key ?? null;

  if (status === "resolved") {
    if (!dedupKey) return { result: "noop" };
    const open = await openByDedup(db, dedupKey);
    if (open.length === 0) return { result: "noop" };
    const closed: AlertRow[] = [];
    for (const a of open) {
      // Conditional so two recoveries arriving together close (and announce) once.
      if (!(await resolveOpenAlert(env, a.id))) continue;
      closed.push(a);
      // Recovery from the monitoring source (alert webhook, Zendesk solved,
      // partner status page) closes the alert with no person involved.
      await auditSystem(env, input.source ?? "http", "alert.auto_resolve", { type: "alert", id: a.id }, { dedup_key: dedupKey });
    }
    if (closed.length === 0) return { result: "noop" };
    await announceRecovery(env, db, closed);
    return { result: "resolved", count: closed.length };
  }

  // firing
  if (dedupKey) {
    // An open alert whose incident is already resolved is handled by nobody
    // (#535): a genuine re-fire closes it and opens a fresh alert that pages.
    // A duplicate delivery (within DUPLICATE_DELIVERY_MS) still just folds.
    const cutoff = new Date(Date.now() - DUPLICATE_DELIVERY_MS).toISOString();
    for (const s of await closeStrandedAlerts(env, dedupKey, cutoff)) {
      await auditSystem(env, input.source ?? "http", "alert.refire_after_resolve", { type: "alert", id: s.id }, {
        dedup_key: dedupKey,
        incident_id: s.incident_id,
      });
    }
    const open = await openByDedup(db, dedupKey);
    if (open.length > 0) {
      const { outcome: folded, refired } = await foldInto(env, db, open[0], input);
      const linkedAlert = open.find((a) => a.incident_id);
      const promoted = linkedAlert?.incident_id;
      // A duplicate delivery is not news: no incident note, no page edit (#187).
      if (!refired) return folded;
      if (folded.result === "deduped") await refreshPage(env, db, folded.alert);
      // Still open but already promoted: the incident must hear about it (#183).
      if (promoted) {
        const nowWorse =
          folded.result === "deduped" && folded.alert.severity !== open[0].severity ? folded.alert.severity : null;
        const told = await noteRefireInIncident(env, db, promoted, input, dedupKey, !!linkedAlert?.attached_by, nowWorse);
        if (told) return { result: "linked", incident_id: promoted };
      }
      return folded;
    }

    const linked = await openIncidentForKey(db, dedupKey);
    if (linked) {
      await noteRefireInIncident(env, db, linked.incident_id, input, dedupKey, !!linked.attached_by);
      return { result: "linked", incident_id: linked.incident_id };
    }
  }

  const id = uid("alert");
  const inserted = await insertFiringAlert(env, {
    id,
    source: input.source ?? "http",
    dedupKey,
    title: input.title,
    body: input.body ?? null,
    severity: input.severity ?? null,
    route: input.route ?? "internal",
    receivedAt: nowIso(),
  });
  if (!inserted && dedupKey) {
    // Another delivery of the same alert won the insert: fold into it.
    const open = await openByDedup(db, dedupKey);
    // Concurrent copies are one firing, never a re-fire (#187).
    if (open.length > 0) return (await foldInto(env, db, open[0])).outcome;
    // The winner already recovered in between: this firing is new again.
    return ingestAlert(env, input);
  }
  const alert = await db.get<AlertRow>("SELECT * FROM oncall_alerts WHERE id = ?", [id]);
  await auditSystem(env, input.source ?? "http", "alert.create", { type: "alert", id }, {
    severity: input.severity ?? null,
    route: input.route ?? "internal",
  });
  return { result: "created", alert: alert! };
}

/**
 * After recovery: rewrite each closed alert's Slack messages to "Recovered"
 * (buttons removed, issue #167) and post one line in every still-open incident
 * they were promoted to (issue #166). Best-effort: Slack failures never undo the
 * recovery.
 */
async function announceRecovery(env: Env, db: D1Db, closed: AlertRow[]): Promise<void> {
  const { markAlertMessagesRecovered, notifyIncidentOfAlert } = await import("./notifier");
  const at = nowIso();
  const told = new Set<string>();
  for (const a of closed) {
    await markAlertMessagesRecovered(env, a, at);
    // One note per incident and alert: several alerts can share an incident (#227).
    const toldKey = `${a.incident_id}|${a.attached_by ? a.id : ""}`;
    if (!a.incident_id || told.has(toldKey)) continue;
    told.add(toldKey);
    const inc = await db.get<{ channel: string | null }>(
      `SELECT c.channel AS channel FROM incidents i
         LEFT JOIN incident_channels c ON c.incident_id = i.id
        WHERE i.id = ? AND i.status != 'resolved'`,
      [a.incident_id],
    );
    if (inc?.channel) {
      await notifyIncidentOfAlert(
        env,
        inc.channel,
        `:white_check_mark: ${alertRole(!!a.attached_by)} recovered: *${escapeMrkdwn(a.title)}*. The incident stays open until you resolve it.`,
      );
    }
  }
}

/** All open (firing/ack) alerts, newest first — for the web On-call section. */
export async function listOpenAlerts(env: Env): Promise<AlertRow[]> {
  const rows = await new D1Db(env.DB).all<AlertRow & { linked_open: number }>(
    `SELECT a.*, CASE WHEN i.status IS NOT NULL AND i.status != 'resolved' THEN 1 ELSE 0 END AS linked_open
       FROM oncall_alerts a LEFT JOIN incidents i ON i.id = a.incident_id
      WHERE a.status IN ('firing','ack') ORDER BY a.received_at DESC`,
  );
  // An alert whose incident is resolved is handled by nobody (#535): show it
  // unlinked, so Create incident and Add to open incident are offered again.
  return rows.map(({ linked_open, ...a }) => (linked_open ? a : { ...a, incident_id: null, attached_by: null }));
}

export async function getAlert(env: Env, id: string): Promise<AlertRow | null> {
  return new D1Db(env.DB).get<AlertRow>("SELECT * FROM oncall_alerts WHERE id = ?", [id]);
}
