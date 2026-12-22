/// <reference types="@cloudflare/workers-types" />
// Insights — aggregate analytics dashboards over the data we already record
// (incidents: severity, routing_path, created_at, resolved_at; post-mortem action
// items). Builds on the reporting metrics; this adds the breakdowns + trend a
// dashboard shows. See ROADMAP.md → "Insights = dashboards". Pure over the Db port.

import { selectableSeverities, severityScheme } from "../status/severityScheme";
import type { Db } from "../status/sink";
import { acknowledgeSeconds } from "./acknowledge";
import type { IncidentSeverity, RoutingPath } from "../status/types";

export interface Bucket {
  key: string;
  count: number;
  /** Mean time to resolve (seconds) for resolved incidents in this bucket; null if none. */
  mttr_seconds: number | null;
  /** Mean time to acknowledge (seconds), see ./acknowledge; null if none acknowledged. */
  mtta_seconds: number | null;
}

export interface MonthPoint {
  month: string; // "YYYY-MM"
  opened: number;
  resolved: number;
}

export interface Insights {
  from: string;
  to: string;
  total_opened: number;
  by_severity: Bucket[]; // sev1..sev4 (fixed order, worst first)
  by_routing_path: Bucket[]; // internal, external
  by_month: MonthPoint[]; // chronological, opened+resolved per month in window
  open_action_items: number;
  overall_mttr_seconds: number | null;
  /** Mean time to acknowledge (seconds) across incidents opened in the window; null if none. */
  overall_mtta_seconds: number | null;
}

interface IncidentRow {
  id: string;
  severity: IncidentSeverity;
  routing_path: RoutingPath;
  created_at: string;
  resolved_at: string | null;
  identified_at: string | null;
  /** Seconds to first acknowledgement (filled for `opened` rows only). */
  ack_seconds?: number | null;
}

const PATHS: RoutingPath[] = ["internal", "external", "support"];

function secondsBetween(a: string, b: string): number {
  return (new Date(b).getTime() - new Date(a).getTime()) / 1000;
}
function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}
function monthKey(iso: string): string {
  return iso.slice(0, 7); // "YYYY-MM"
}

/** Bucket incidents by a key extractor, computing count + MTTR per bucket. */
function bucketBy(
  rows: IncidentRow[],
  keys: string[],
  keyOf: (r: IncidentRow) => string,
): Bucket[] {
  return keys.map((key) => {
    const inBucket = rows.filter((r) => keyOf(r) === key);
    const mttrs = inBucket
      .filter((r) => r.resolved_at)
      .map((r) => secondsBetween(r.created_at, r.resolved_at as string))
      .filter((s) => s >= 0);
    const mttas = inBucket
      .map((r) => r.ack_seconds)
      .filter((s): s is number => s !== null && s !== undefined);
    return {
      key,
      count: inBucket.length,
      mttr_seconds: mean(mttrs),
      mtta_seconds: mean(mttas),
    };
  });
}

/** Build insights for [from, to). */
export async function buildInsights(db: Db, from: string, to: string): Promise<Insights> {
  const opened = await db.all<IncidentRow>(
    "SELECT id, severity, routing_path, created_at, resolved_at, identified_at FROM incidents WHERE created_at >= ? AND created_at < ? AND is_drill = 0 AND force_closed_at IS NULL",
    [from, to],
  );
  const resolvedInWindow = await db.all<IncidentRow>(
    "SELECT id, severity, routing_path, created_at, resolved_at, identified_at FROM incidents WHERE resolved_at >= ? AND resolved_at < ? AND is_drill = 0 AND force_closed_at IS NULL",
    [from, to],
  );
  for (const r of opened) r.ack_seconds = await acknowledgeSeconds(db, r);
  const backlogRow = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM postmortem_action_items ai JOIN postmortems pm ON pm.id = ai.postmortem_id JOIN incidents i ON i.id = pm.incident_id WHERE ai.done = 0 AND i.is_drill = 0 AND i.force_closed_at IS NULL",
  );

  // Monthly trend: opened per month (from `opened`) + resolved per month.
  const months = new Map<string, { opened: number; resolved: number }>();
  const touch = (m: string) => months.get(m) ?? { opened: 0, resolved: 0 };
  for (const r of opened) {
    const m = monthKey(r.created_at);
    const e = touch(m);
    e.opened++;
    months.set(m, e);
  }
  for (const r of resolvedInWindow) {
    if (!r.resolved_at) continue;
    const m = monthKey(r.resolved_at);
    const e = touch(m);
    e.resolved++;
    months.set(m, e);
  }
  const by_month: MonthPoint[] = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => ({ month, opened: v.opened, resolved: v.resolved }));

  const overallMttr = mean(
    resolvedInWindow
      .filter((r) => r.resolved_at)
      .map((r) => secondsBetween(r.created_at, r.resolved_at as string))
      .filter((s) => s >= 0),
  );
  // MTTA over incidents OPENED in the window that have been acknowledged.
  const overallMtta = mean(
    opened.map((r) => r.ack_seconds).filter((s): s is number => s !== null && s !== undefined),
  );

  return {
    from,
    to,
    total_opened: opened.length,
    // One bucket per tier the scheme shows (#381). The SEV scheme has no
    // fourth tier, so a stored sev4 counts as SEV3 there.
    by_severity: bucketBy(opened, [...selectableSeverities()], (r) =>
      severityScheme() === "sev" && r.severity === "sev4" ? "sev3" : r.severity,
    ),
    by_routing_path: bucketBy(opened, PATHS, (r) => r.routing_path),
    by_month,
    open_action_items: backlogRow?.n ?? 0,
    overall_mttr_seconds: overallMttr,
    overall_mtta_seconds: overallMtta,
  };
}
