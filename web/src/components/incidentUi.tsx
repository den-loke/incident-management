import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { IncidentBadge } from "@/components/StatusBadge";
import { IncidentActions } from "@/components/IncidentActions";
import { PostmortemSection } from "@/components/PostmortemSection";
import { PostIncidentFlowSection } from "@/components/PostIncidentFlowSection";
import type { Component, Incident, IncidentSeverity } from "@/types";
import { fmt, realIdentifiedAt } from "@/lib/format";
import {
  ROLE_LABEL,
  SEVERITY_LABEL,
  RESPONSE_MEANING,
  responseFor,
  responseLabel,
  rolesFor,
  type RoleAssignment,
  type RoutingPath,
} from "@/types";
import { uname } from "@/lib/utils";
import { SlackText } from "@/components/SlackText";

export { fmt, realIdentifiedAt };

/** Human duration between two ISO instants, e.g. "1h 45m", "3d 2h", "45s". */
export function fmtDuration(fromIso: string, toIso: string): string {
  const ms = new Date(toIso).getTime() - new Date(fromIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

export interface IncidentDurations {
  /** created → (resolved|now). */
  total: string;
  /** created → identified_at (time to detect/acknowledge); null if not identified. */
  timeToIdentify: string | null;
  /** created → resolved_at (time to fix); null if unresolved. */
  timeToResolve: string | null;
  /** started_at → created (time to detect); null unless started_at is set (#606). */
  timeToDetect: string | null;
  /** started_at → (resolved|now); null unless started_at is set. */
  totalFromStart: string | null;
}

/** Derive the durations block from an incident's lifecycle timestamps. */
export function deriveDurations(incident: Incident): IncidentDurations {
  const end = incident.resolved_at ?? new Date().toISOString();
  const identifiedAt = realIdentifiedAt(incident);
  return {
    total: fmtDuration(incident.created_at, end),
    timeToIdentify: identifiedAt ? fmtDuration(incident.created_at, identifiedAt) : null,
    timeToResolve: incident.resolved_at
      ? fmtDuration(incident.created_at, incident.resolved_at)
      : null,
    timeToDetect: incident.started_at ? fmtDuration(incident.started_at, incident.created_at) : null,
    totalFromStart: incident.started_at ? fmtDuration(incident.started_at, end) : null,
  };
}

const GAP_THRESHOLD_MS = 60 * 60 * 1000; // surface a marker when > 1h between updates.

/** Whether to render a "N later…" gap marker between two consecutive updates. */
export function gapLabel(newerIso: string, olderIso: string): string | null {
  const ms = new Date(newerIso).getTime() - new Date(olderIso).getTime();
  if (!Number.isFinite(ms) || ms <= GAP_THRESHOLD_MS) return null;
  return `${fmtDuration(olderIso, newerIso)} later`;
}

const SEVERITY_RANK: Record<Component["status"], number> = {
  operational: 0,
  under_maintenance: 1,
  degraded_performance: 2,
  partial_outage: 3,
  major_outage: 4,
};

/** Active-incident order: highest severity first (sev1 < sev2 < sev3), then the one open longest. */
export function sortBySeverity<T extends Pick<Incident, "severity" | "created_at">>(incidents: T[]): T[] {
  return [...incidents].sort(
    (a, b) => a.severity.localeCompare(b.severity) || a.created_at.localeCompare(b.created_at),
  );
}

export function worstIncident<T extends Pick<Incident, "severity" | "created_at">>(incidents: T[]): T | undefined {
  return sortBySeverity(incidents)[0];
}

export function overallLine(components: Component[], hasActive: boolean): string {
  if (hasActive) return "Active incident in progress";
  const worst = components.reduce<Component["status"]>(
    (acc, c) => (SEVERITY_RANK[c.status] > SEVERITY_RANK[acc] ? c.status : acc),
    "operational",
  );
  return worst === "operational" ? "All systems operational" : "Degraded service";
}

export function RolesLine({
  roles,
  names,
  path = "internal",
  severity,
}: {
  roles: RoleAssignment[];
  names?: Record<string, string>;
  path?: RoutingPath;
  severity?: IncidentSeverity;
}) {
  const byRole = new Map(roles.map((r) => [r.role, r.slack_user_id]));
  return (
    <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {rolesFor(path, severity).map((role) => (
        <span key={role}>
          {ROLE_LABEL[role]}:{" "}
          <span className="text-foreground">
            {byRole.has(role) ? uname(byRole.get(role)!, names) : "unassigned"}
          </span>
        </span>
      ))}
    </div>
  );
}

/**
 * Full incident card — header, roles, timeline, and (active) live actions or
 * (resolved) post-incident flow + post-mortem. Used on the incident detail page.
 * `compact` (list view) hides the timeline body and post-incident detail.
 */
export function IncidentCard({
  incident,
  onChange,
  compact = false,
  names,
}: {
  incident: Incident;
  onChange: () => void;
  compact?: boolean;
  names?: Record<string, string>;
}) {
  const active = incident.status !== "resolved";
  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between space-y-0 pb-3">
        <div className="space-y-1">
          <CardTitle className="text-base">{incident.name}</CardTitle>
          <p className="text-xs text-muted-foreground">
            Opened {fmt(incident.created_at)}
            {incident.resolved_at ? ` · Resolved ${fmt(incident.resolved_at)}` : ""}
          </p>
          {incident.channel ? (
            <a
              href={(incident.channel_url ?? `https://slack.com/app_redirect?channel=${incident.channel}`)}
              target="_blank"
              rel="noreferrer"
              className="text-xs underline underline-offset-2 hover:no-underline"
            >
              Open in Slack ↗
            </a>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline">{SEVERITY_LABEL[incident.severity]}</Badge>
          <Badge variant="outline" title={RESPONSE_MEANING[responseFor(incident.routing_path, incident.severity)]}>
            {responseLabel(incident.routing_path, incident.severity)}
          </Badge>
          <IncidentBadge status={incident.status} forceClosed={!!incident.force_closed_at} />
        </div>
      </CardHeader>
      {!compact && (
        <CardContent>
          <RolesLine roles={incident.roles} names={names} path={incident.routing_path} severity={incident.severity} />
          {incident.updates.length === 0 ? (
            <p className="text-sm text-muted-foreground">No updates yet.</p>
          ) : (
            <ol className="space-y-3 pl-1">
              {incident.updates.map((u) => (
                <li key={u.id} className="space-y-1">
                  <div className="flex items-center gap-2">
                    <IncidentBadge status={u.status} />
                    <time className="text-xs text-muted-foreground">{fmt(u.created_at)}</time>
                  </div>
                  <p className="text-sm"><SlackText text={u.body} names={names} /></p>
                </li>
              ))}
            </ol>
          )}
          {active && (
            <div className="mt-4">
              <IncidentActions
                incidentId={incident.id}
                severity={incident.severity}
                routingPath={incident.routing_path}
                status={incident.status}
                pending={
                  incident.pending_resolution
                    ? { requested_by: incident.pending_resolution.requested_by, note: incident.pending_resolution.note }
                    : null
                }
                onDone={onChange}
                names={names ?? {}}
              />
            </div>
          )}
          {!active && (
            <>
              <div className="my-4">
                <Separator />
              </div>
              <PostIncidentFlowSection incidentId={incident.id} />
              <PostmortemSection incidentId={incident.id} />
            </>
          )}
        </CardContent>
      )}
    </Card>
  );
}
