/// <reference types="@cloudflare/workers-types" />
// Append-only audit log. See migrations/0017_audit_log.sql and ROADMAP → "Audit log".
//
// recordAudit is BEST-EFFORT and never throws: an audit failure must not fail the
// action being audited. Records are written at the surface boundary (web route /
// Slack interactivity), where the actor is known, so no internal service needs an
// actor parameter threaded through it.

import type { Env } from "../env";
import { D1Db } from "../status/d1";

export type AuditSource = "web" | "slack" | "system" | "mcp";

export interface AuditEntry {
  actor: string;
  action: string;
  target_type?: string | null;
  target_id?: string | null;
  detail?: Record<string, unknown> | null;
  source?: AuditSource;
}

export interface AuditRow {
  id: string;
  at: string;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  detail: string | null; // JSON string as stored
  source: string;
}

function uid(): string {
  return `aud_${crypto.randomUUID()}`;
}

/**
 * Append one audit record. Never throws — on any DB error it swallows and
 * returns, because losing an audit line must never break the audited action.
 */
export async function recordAudit(env: Env, entry: AuditEntry): Promise<void> {
  try {
    await new D1Db(env.DB).run(
      `INSERT INTO audit_log (id, actor, action, target_type, target_id, detail, source)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        uid(),
        entry.actor,
        entry.action,
        entry.target_type ?? null,
        entry.target_id ?? null,
        entry.detail ? JSON.stringify(entry.detail) : null,
        entry.source ?? "web",
      ],
    );
  } catch {
    /* best-effort: never fail the audited action on an audit write error */
  }
}

export interface AuditView {
  id: string;
  at: string;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  detail: Record<string, unknown> | null;
  source: string;
  /** Human title of the target (feature request title, maintenance title, token name…), when it still exists. */
  target_label: string | null;
}

// Which table holds the human title for each kind of audit target (#217).
const LABEL_SOURCES: Record<string, { table: string; column: string }> = {
  incident: { table: "incidents", column: "name" },
  feature_request: { table: "feature_requests", column: "title" },
  maintenance: { table: "maintenance_windows", column: "title" },
  mcp_agent: { table: "mcp_agent_tokens", column: "agent_name" },
  alert: { table: "oncall_alerts", column: "title" },
  action_item: { table: "postmortem_action_items", column: "description" },
};

async function resolveLabels(db: D1Db, rows: AuditRow[]): Promise<Map<string, string>> {
  const byType = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r.target_type || !r.target_id || !LABEL_SOURCES[r.target_type]) continue;
    (byType.get(r.target_type) ?? byType.set(r.target_type, new Set()).get(r.target_type)!).add(r.target_id);
  }
  const out = new Map<string, string>();
  for (const [type, idSet] of byType) {
    const { table, column } = LABEL_SOURCES[type];
    const ids = [...idSet];
    // D1 caps bound parameters per statement, so look titles up in chunks.
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const found = await db.all<{ id: string; label: string }>(
        `SELECT id, ${column} AS label FROM ${table} WHERE id IN (${chunk.map(() => "?").join(",")})`,
        chunk,
      );
      for (const f of found) out.set(`${type}:${f.id}`, f.label);
    }
  }
  return out;
}

/** Newest-first audit entries, optionally scoped to one target. */
export async function listAudit(
  env: Env,
  opts: { limit?: number; targetId?: string } = {},
): Promise<AuditView[]> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const db = new D1Db(env.DB);
  const rows = opts.targetId
    ? await db.all<AuditRow>(
        "SELECT * FROM audit_log WHERE target_id = ? ORDER BY at DESC, rowid DESC LIMIT ?",
        [opts.targetId, limit],
      )
    : await db.all<AuditRow>("SELECT * FROM audit_log ORDER BY at DESC, rowid DESC LIMIT ?", [limit]);
  const labels = await resolveLabels(db, rows);
  return rows.map((r) => ({
    ...r,
    detail: r.detail ? (JSON.parse(r.detail) as Record<string, unknown>) : null,
    target_label: r.target_type && r.target_id ? (labels.get(`${r.target_type}:${r.target_id}`) ?? null) : null,
  }));
}

/**
 * Audit an action a person took in Slack (button, modal, slash command,
 * @-mention, reaction). Actor is `slack:<user id>`, source `slack`.
 */
export function auditSlack(
  env: Env,
  userId: string | undefined,
  action: string,
  target: { type: string; id: string } | null,
  detail?: Record<string, unknown>,
): Promise<void> {
  return recordAudit(env, {
    actor: `slack:${userId ?? "unknown"}`,
    action,
    target_type: target?.type ?? null,
    target_id: target?.id ?? null,
    detail: detail ?? null,
    source: "slack",
  });
}

/**
 * Audit an action the system took on its own (cron sweep, DO alarm, alert
 * auto-resolve). Actor is `system:<component>`, source `system`.
 */
export function auditSystem(
  env: Env,
  component: string,
  action: string,
  target: { type: string; id: string } | null,
  detail?: Record<string, unknown>,
): Promise<void> {
  return recordAudit(env, {
    actor: `system:${component}`,
    action,
    target_type: target?.type ?? null,
    target_id: target?.id ?? null,
    detail: detail ?? null,
    source: "system",
  });
}
