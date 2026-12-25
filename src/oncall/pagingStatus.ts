// Paging state for one incident (#637): every on-call page linked to it (drill
// page, unclaimed Engineering Lead page, an alert promoted or added to it) and
// every escalation to a named person, read from what is already stored:
// oncall_alerts + oncall_escalations for pages, the audit log for escalations.
// One reader feeds the page messages' status line, the pinned card, the web
// incident page and Claude (MCP), so they always say the same thing.
// Read-only: acknowledging a page never makes anyone the lead.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { ESCALATE_ACK_WINDOW_MS } from "../incidents/escalate";

export type DeliveryChannel = "slack" | "sms" | "voice";

export interface PageStep {
  level: number;
  /** Slack user id paged, or null for the channel broadcast (level 2) or an empty rotation. */
  target: string | null;
  /** True for the last-resort broadcast to the whole channel. */
  broadcast: boolean;
  at: string;
  deliveries: { channel: DeliveryChannel; ok: boolean }[];
}

export interface PageState {
  alert_id: string;
  /** drill = drill on-call page; lead = unclaimed Engineering Lead page; alert = a monitoring alert. */
  kind: "drill" | "lead" | "alert";
  title: string;
  started_at: string;
  steps: PageStep[];
  acknowledged: { by: string; at: string } | null;
  /** Still waiting for someone to acknowledge (firing, nobody acked). */
  open: boolean;
  /** Ended without an acknowledgement (alert recovered, or its drill ended). */
  ended: boolean;
  failed_deliveries: number;
}

export interface EscalationState {
  target: string;
  from: string;
  at: string;
  /** delivered = DM landed; failed = it didn't; answered = joined, spoke or claimed a role; here = already in the channel. */
  status: "waiting" | "answered" | "here" | "failed";
  answered_at: string | null;
  /** The channel was told nobody had answered (the nudge). */
  no_answer_noted: boolean;
  /** How they were reached when texts and calls were asked for (#641); absent = Slack only. */
  deliveries?: { channel: DeliveryChannel; ok: boolean }[];
  /** Texts and calls were asked for but none went: no number on file, or not set up. */
  phone_skipped?: "no_phone" | "not_set_up";
}

export interface IncidentPaging {
  pages: PageState[];
  escalations: EscalationState[];
}

interface AlertRowLite {
  id: string;
  source: string;
  title: string;
  status: string;
  received_at: string;
}
interface EscRow {
  alert_id: string;
  level: number;
  target: string;
  channel: string;
  fired_at: string;
  delivery_status: string;
  acked_at: string | null;
  acked_by: string | null;
}

function kindOf(source: string): PageState["kind"] {
  if (source === "drill") return "drill";
  if (source === "lead_unclaimed") return "lead";
  return "alert";
}

/** Build one page's state from its escalation rows (oldest first). Exported for tests. */
export function pageState(alert: AlertRowLite, rows: EscRow[]): PageState {
  const byLevel = new Map<number, EscRow[]>();
  for (const r of rows) byLevel.set(r.level, [...(byLevel.get(r.level) ?? []), r]);
  const steps: PageStep[] = [...byLevel.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([level, rs]) => {
      const broadcast = level >= 2;
      const t = rs[0].target;
      return {
        level,
        broadcast,
        target: broadcast || !/^[UW][A-Z0-9]+$/.test(t) ? null : t,
        at: rs.reduce((m, r) => (r.fired_at < m ? r.fired_at : m), rs[0].fired_at),
        deliveries: rs.map((r) => ({ channel: r.channel as DeliveryChannel, ok: r.delivery_status !== "failed" })),
      };
    });
  const acks = rows.filter((r) => r.acked_at).sort((a, b) => (a.acked_at! < b.acked_at! ? -1 : 1));
  const acknowledged = acks.length ? { by: acks[0].acked_by ?? "someone", at: acks[0].acked_at! } : null;
  return {
    alert_id: alert.id,
    kind: kindOf(alert.source),
    title: alert.title,
    started_at: steps[0]?.at ?? alert.received_at,
    steps,
    acknowledged,
    open: alert.status === "firing" && !acknowledged,
    ended: alert.status === "resolved" && !acknowledged,
    failed_deliveries: steps.reduce((n, s) => n + s.deliveries.filter((d) => !d.ok).length, 0),
  };
}

/** One alert's page state, or null when it never paged. */
export async function alertPage(env: Env, alertId: string): Promise<PageState | null> {
  const db = new D1Db(env.DB);
  const a = await db.get<AlertRowLite>("SELECT id, source, title, status, received_at FROM oncall_alerts WHERE id = ?", [alertId]);
  if (!a) return null;
  const rows = await db.all<EscRow>(
    "SELECT alert_id, level, target, channel, fired_at, delivery_status, acked_at, acked_by FROM oncall_escalations WHERE alert_id = ? ORDER BY fired_at ASC",
    [alertId],
  );
  return rows.length ? pageState(a, rows) : null;
}

/** Pages linked to an incident, oldest first. */
export async function incidentPages(env: Env, incidentId: string): Promise<PageState[]> {
  const db = new D1Db(env.DB);
  const alerts = await db.all<AlertRowLite>(
    "SELECT id, source, title, status, received_at FROM oncall_alerts WHERE incident_id = ? ORDER BY received_at ASC",
    [incidentId],
  );
  if (!alerts.length) return [];
  const out: PageState[] = [];
  for (const a of alerts) {
    const rows = await db.all<EscRow>(
      "SELECT alert_id, level, target, channel, fired_at, delivery_status, acked_at, acked_by FROM oncall_escalations WHERE alert_id = ? ORDER BY fired_at ASC",
      [a.id],
    );
    // An alert that never paged (e.g. a partner notice) isn't a page.
    if (rows.length) out.push(pageState(a, rows));
  }
  return out;
}

interface AuditRow {
  at: string;
  actor: string;
  action: string;
  detail: string | null;
}

/** Escalations to named people (from the audit log), oldest first. Exported for tests. */
export function escalationStates(rows: AuditRow[]): EscalationState[] {
  const list: EscalationState[] = [];
  const latest = new Map<string, EscalationState>();
  for (const r of rows) {
    let d: { target?: string; delivered?: boolean; present?: boolean; dm?: boolean; phone?: { sms: boolean; voice: boolean } | "no_phone" | "not_set_up" } = {};
    try {
      d = r.detail ? JSON.parse(r.detail) : {};
    } catch {
      /* ignore */
    }
    if (r.action === "incident.escalate" && d.target) {
      const ph = d.phone;
      const e: EscalationState = {
        target: d.target,
        from: r.actor.replace(/^(slack|web|claude):/, ""),
        at: r.at,
        status: d.delivered === false ? "failed" : d.present ? "here" : "waiting",
        answered_at: d.present ? r.at : null,
        no_answer_noted: false,
        ...(ph && typeof ph === "object"
          ? { deliveries: [{ channel: "slack" as const, ok: d.dm !== false }, { channel: "sms" as const, ok: !!ph.sms }, { channel: "voice" as const, ok: !!ph.voice }] }
          : {}),
        ...(ph === "no_phone" || ph === "not_set_up" ? { phone_skipped: ph } : {}),
      };
      list.push(e);
      latest.set(d.target, e);
    } else if (r.action === "incident.escalate.ack") {
      // Every earlier escalation to this person still waiting, within the
      // acknowledgement window of the answer, counts as answered (#663).
      const who = r.actor.replace(/^slack:/, "");
      for (const e of list) {
        if (e.target !== who || e.status !== "waiting") continue;
        if (Date.parse(r.at) - Date.parse(e.at) >= ESCALATE_ACK_WINDOW_MS) continue;
        e.status = "answered";
        e.answered_at = r.at;
      }
    } else if (r.action === "incident.escalate.nudge" && d.target) {
      const e = latest.get(d.target);
      if (e) e.no_answer_noted = true;
    }
  }
  // An escalation nobody answered within the acknowledgement window stays
  // "waiting" (no answer): an arrival after that isn't counted as an answer.
  return list;
}

export async function incidentEscalations(env: Env, incidentId: string): Promise<EscalationState[]> {
  const rows = await new D1Db(env.DB).all<AuditRow>(
    `SELECT at, actor, action, detail FROM audit_log
      WHERE target_type = 'incident' AND target_id = ?
        AND action IN ('incident.escalate', 'incident.escalate.ack', 'incident.escalate.nudge')
      ORDER BY at ASC`,
    [incidentId],
  );
  return escalationStates(rows);
}

export async function incidentPaging(env: Env, incidentId: string): Promise<IncidentPaging> {
  const [pages, escalations] = await Promise.all([
    incidentPages(env, incidentId).catch(() => []),
    incidentEscalations(env, incidentId).catch(() => []),
  ]);
  return { pages, escalations };
}

// --- Slack text ---

/** Slack time token: each reader's own time zone. */
function at(iso: string): string {
  const s = Math.floor(new Date(iso).getTime() / 1000);
  return `<!date^${s}^{time}|${iso}>`;
}

const CHANNEL_WORD: Record<DeliveryChannel, string> = { slack: "Slack", sms: "text", voice: "call" };

function who(id: string): string {
  if (id.startsWith("twilio:")) return "phone";
  const u = id.replace(/^(web|slack|claude):/, "");
  return /^[UW][A-Z0-9]+$/.test(u) ? `<@${u}>` : u;
}

/** One step, e.g. `<@U1> 11:04 (Slack, text, *call failed*)`. */
function stepText(s: PageStep): string {
  const name = s.broadcast ? "everyone in the channel" : s.target ? `<@${s.target}>` : "*nobody on call*";
  const ok = s.deliveries.filter((d) => d.ok).map((d) => CHANNEL_WORD[d.channel]);
  const bad = s.deliveries.filter((d) => !d.ok).map((d) => `*${CHANNEL_WORD[d.channel]} failed*`);
  return `${name} ${at(s.at)} (${[...ok, ...bad].join(", ")})`;
}

const KIND_LABEL: Record<PageState["kind"], string> = {
  drill: "Drill on-call page",
  lead: "Engineering Lead page",
  alert: "On-call page",
};

/**
 * One line for a page: who was paged, by which means, who it moved on to and
 * when, and how it stands. `outcome: false` leaves out the acknowledgement
 * (for a page message that already says "Acked by …").
 */
export function pageLine(p: PageState, opts: { outcome?: boolean; label?: boolean } = {}): string {
  const steps = p.steps.map(stepText).join(" → ");
  const head = opts.label === false ? "" : `*${KIND_LABEL[p.kind]}:* `;
  let tail = "";
  if (p.acknowledged) {
    if (opts.outcome !== false) tail = ` · :white_check_mark: acknowledged by ${who(p.acknowledged.by)} ${at(p.acknowledged.at)}`;
  } else if (p.open) {
    tail = " · :warning: *nobody has acknowledged yet*";
  } else if (p.ended) {
    tail = " · ended without an acknowledgement";
  }
  return `${head}${steps}${tail}`;
}

export function escalationLine(e: EscalationState): string {
  const means = e.deliveries
    ? ` (${e.deliveries.map((d) => (d.ok ? CHANNEL_WORD[d.channel] : `*${CHANNEL_WORD[d.channel]} failed*`)).join(", ")})`
    : e.phone_skipped === "no_phone"
      ? " (Slack only: no phone number on file)"
      : e.phone_skipped === "not_set_up"
        ? " (Slack only: texts and calls aren't set up)"
        : "";
  const base = `*Escalated* to <@${e.target}>${means} by <@${e.from}> ${at(e.at)}`;
  switch (e.status) {
    case "failed":
      return `${base} · :x: *the direct message couldn't be delivered*`;
    case "here":
      return `${base} · already in the channel`;
    case "answered":
      return `${base} · :white_check_mark: answered ${at(e.answered_at!)}`;
    default:
      return `${base} · :warning: *no answer yet*`;
  }
}

/** Is this escalation still waiting, for the card (only recent ones). */
function escalationOpen(e: EscalationState, now: number): boolean {
  return e.status === "waiting" && now - Date.parse(e.at) < ESCALATE_ACK_WINDOW_MS;
}

/** The card's paging lines: open pages and escalations still waiting. Empty when nothing is open. */
export function cardPagingLines(p: IncidentPaging, now = Date.now()): string[] {
  return [
    ...p.pages.filter((x) => x.open).map((x) => pageLine(x)),
    ...p.escalations.filter((e) => escalationOpen(e, now)).map(escalationLine),
  ];
}
