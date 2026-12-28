/// <reference types="@cloudflare/workers-types" />
// Follow-ups + incident history. See ROADMAP.md → "Follow-ups (first-class) +
// historical incidents". A standing, cross-incident view of follow-up action
// items (open/done, owner, linked Jira, which incident) and a browsable history
// of past incidents. Read-only aggregation over existing tables (postmortems +
// postmortem_action_items + incidents); pure over the Db port.

import { isOverdueAt } from "../postmortem/due";
import type { Db } from "../status/sink";
import { readComponentIds } from "../incidents/incidentComponents";
import { readRegions, regionsLabel, type RegionId } from "../incidents/regions";
import { responseFields, type IncidentResponse, type IncidentSeverity, type IncidentStatus, type RoutingPath } from "../status/types";

export interface FollowUp {
  id: string;
  description: string;
  owner: string | null;
  owner_slack_id: string | null;
  due_at: string | null;
  overdue: boolean;
  done: boolean;
  jira_key: string | null;
  incident_id: string;
  incident_name: string;
  postmortem_status: "draft" | "published";
  created_at: string;
}

export interface HistoryIncident {
  id: string;
  name: string;
  status: IncidentStatus;
  severity: IncidentSeverity;
  routing_path: RoutingPath;
  /** The response in force: the routing path, raised to Full at SEV1/SEV2 (#376). */
  response: IncidentResponse;
  response_label: string;
  /** Affected regions as ids; [] = all regions (#519). */
  regions: RegionId[];
  regions_label: string;
  /** Affected status-page components, by name (#519). */
  components: string[];
  created_at: string;
  resolved_at: string | null;
  has_postmortem: boolean;
  open_action_items: number;
  /** Present only when the caller asked for drills (include_drills, #511). */
  is_drill?: boolean;
  /** Present with is_drill: a drill ended by force close (#557), not a joint resolve (#572). */
  force_closed?: boolean;
  /** Present only when the caller asked for archived incidents (include_archived, #670). */
  archived?: boolean;
}

interface FollowUpRow {
  id: string;
  description: string;
  owner: string | null;
  owner_slack_id: string | null;
  due_at: string | null;
  done: number;
  jira_key: string | null;
  incident_id: string;
  incident_name: string;
  postmortem_status: "draft" | "published";
  created_at: string;
}

/**
 * All follow-up action items across every incident, joined to their incident +
 * post-mortem. `onlyOpen` (default true) hides completed ones — the "what's
 * outstanding" view; pass false for the full audit.
 */
export async function listFollowUps(db: Db, onlyOpen = true): Promise<FollowUp[]> {
  const rows = await db.all<FollowUpRow>(
    `SELECT ai.id, ai.description, ai.owner, ai.owner_slack_id, ai.due_at, ai.done, ai.jira_key,
            i.id AS incident_id, i.name AS incident_name,
            pm.status AS postmortem_status, ai.created_at
       FROM postmortem_action_items ai
       JOIN postmortems pm ON pm.id = ai.postmortem_id
       JOIN incidents i    ON i.id = pm.incident_id
      WHERE i.is_drill = 0 AND i.force_closed_at IS NULL${onlyOpen ? " AND ai.done = 0" : ""}
      ORDER BY ai.done ASC, i.created_at DESC, ai.created_at ASC`,
  );
  return rows.map((r) => ({
    id: r.id,
    description: r.description,
    owner: r.owner,
    owner_slack_id: r.owner_slack_id,
    due_at: r.due_at,
    overdue: r.done !== 1 && isOverdueAt(r.due_at),
    done: r.done === 1,
    jira_key: r.jira_key,
    incident_id: r.incident_id,
    incident_name: r.incident_name,
    postmortem_status: r.postmortem_status,
    created_at: r.created_at,
  }));
}

interface HistoryRow {
  id: string;
  name: string;
  status: IncidentStatus;
  severity: IncidentSeverity;
  routing_path: RoutingPath;
  regions: string | null;
  components: string | null;
  created_at: string;
  resolved_at: string | null;
  has_postmortem: number;
  open_action_items: number;
  is_drill: number;
  force_closed_at: string | null;
  archived_at: string | null;
}

/**
 * Browsable incident history: incidents not yet resolved first, then the
 * resolved ones, each group newest raised first (#708), so a small limit never
 * hides something still open. Each row carries whether it has a
 * post-mortem and how many of its action items are still open. Optional filters:
 * severity, routing_path (both exact-match when provided).
 *
 * Each row also carries its affected regions and components (#519), so "which
 * open incidents affect X?" can be answered from one list call.
 *
 * Drills are left out unless include_drills is set (#511): then they are listed
 * too, and every row carries is_drill and force_closed so callers can tell them
 * apart. Reports and analytics never set it. A force-closed incident that isn't a
 * drill is an accidental trigger and is never listed (#557, #572).
 *
 * include_archived stops leaving archived rows out and adds `archived` to every
 * row (#670). Only drills and force-closed incidents can be archived, so on its
 * own it adds no rows: archived drills need include_drills too.
 */
export async function listIncidentHistory(
  db: Db,
  opts: { severity?: IncidentSeverity; routing_path?: RoutingPath; limit?: number; include_drills?: boolean; include_archived?: boolean } = {},
): Promise<HistoryIncident[]> {
  // Drills and force-closed incidents (#557) are left out of history, as of every metric.
  // include_drills adds drills only (#572).
  const where: string[] = opts.include_drills
    ? ["(i.is_drill = 1 OR i.force_closed_at IS NULL)"]
    : ["i.is_drill = 0", "i.force_closed_at IS NULL"];
  // Archived incidents (#624) are left out unless asked for.
  if (!opts.include_archived) where.push("i.archived_at IS NULL");
  const params: unknown[] = [];
  if (opts.severity) {
    where.push("i.severity = ?");
    params.push(opts.severity);
  }
  if (opts.routing_path) {
    where.push("i.routing_path = ?");
    params.push(opts.routing_path);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  params.push(opts.limit ?? 100);

  const rows = await db.all<HistoryRow>(
    `SELECT i.id, i.name, i.status, i.severity, i.routing_path, i.regions, i.components, i.created_at, i.resolved_at, i.is_drill, i.force_closed_at, i.archived_at,
            (SELECT COUNT(*) FROM postmortems pm WHERE pm.incident_id = i.id) AS has_postmortem,
            (SELECT COUNT(*) FROM postmortem_action_items ai
               JOIN postmortems pm2 ON pm2.id = ai.postmortem_id
              WHERE pm2.incident_id = i.id AND ai.done = 0) AS open_action_items
       FROM incidents i
       ${whereSql}
      ORDER BY (i.resolved_at IS NULL) DESC, i.created_at DESC
      LIMIT ?`,
    params,
  );
  const compNames = rows.some((r) => readComponentIds(r.components).length)
    ? new Map((await db.all<{ id: string; name: string }>("SELECT id, name FROM components")).map((c) => [c.id, c.name]))
    : new Map<string, string>();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    status: r.status,
    severity: r.severity,
    routing_path: r.routing_path,
    ...responseFields(r.routing_path, r.severity),
    regions: readRegions(r.regions),
    regions_label: regionsLabel(readRegions(r.regions)),
    components: readComponentIds(r.components).map((id) => compNames.get(id) ?? id),
    created_at: r.created_at,
    resolved_at: r.resolved_at,
    has_postmortem: r.has_postmortem > 0,
    open_action_items: r.open_action_items,
    ...(opts.include_drills ? { is_drill: r.is_drill === 1, force_closed: r.force_closed_at !== null } : {}),
    ...(opts.include_archived ? { archived: r.archived_at !== null } : {}),
  }));
}
