// Status payload for the SPA. Reads the InternalStatusSink D1 tables (source of
// truth) and returns a JSON-serializable snapshot. See docs/ARCHITECTURE.md §5–6.
// The React SPA (web/) renders this; the Worker no longer renders HTML.

import { allRegions, readRegions, type RegionId } from "../incidents/regions";
import { overlayIncidents, readComponentIds, type ComponentWithIncident } from "../incidents/incidentComponents";
import { D1Db } from "../status/d1";
import { InternalStatusSink } from "../status/internalSink";
import type { Incident, IncidentSeverity, IncidentUpdate } from "../status/types";
import { isIncidentSeverity } from "../status/types";
import type { Env } from "../env";
import type { Session } from "../auth/session";
import type { RoleAssignment } from "../roles/types";
import type { ExternalLink } from "../incidents/externalLinks";
import { sortTranscript, type IncidentMessage } from "../incidents/messages";
import { listMaintenance, type MaintenanceWindow } from "../maintenance/service";
import { loadMaintenanceRows, maintenanceForIncident, type IncidentMaintenance, type MaintenanceWindowRow } from "../maintenance/overlap";

export interface PendingResolution {
  requested_by: string;
  requested_at: string;
  note: string | null;
}

export interface IncidentView extends Omit<Incident, "regions"> {
  /** Affected regions; [] = all regions. */
  regions: RegionId[];
  /** Affected status-page components (ids); [] = none marked. */
  components: string[];
  /** Audit actor that declared it (web:U…, slack:U…, mcp:name, system:…), or null. */
  declared_by: string | null;
  /**
   * Severity it was declared at (from the declare's audit row; no severity
   * chosen there means the SEV2 default), or null when there is no declare
   * row. Differs from `severity` once someone changes it (#447).
   */
  declared_severity: IncidentSeverity | null;
  updates: IncidentUpdate[];
  /** Timeline facts (#600): things recorded as happening at a time, oldest first. */
  facts: { id: string; occurred_at: string; body: string; added_by: string; added_at: string }[];
  roles: RoleAssignment[];
  pending_resolution: PendingResolution | null;
  /** Slack channel id for this incident, if a channel was created. */
  channel: string | null;
  /** Browser link to the channel in OUR workspace (team id pinned), or null. */
  channel_url: string | null;
  /** External record links (Jira today), newest first. */
  external_links: ExternalLink[];
  /** Full channel conversation transcript (human + bot), chronological. */
  messages: IncidentMessage[];
  /** Planned maintenance overlapping this incident, or ended in the hour before it (#286). */
  maintenance: IncidentMaintenance[];
}

export interface StatusPayload {
  viewer: { user_id: string; name: string };
  components: ComponentWithIncident[];
  incidents: IncidentView[];
  maintenance: MaintenanceWindow[];
  /** The fixed region list, for pickers and labels. */
  regions: { id: string; label: string; archived: boolean }[];
}

/**
 * Link to a channel in this install's workspace. A bare
 * slack.com/app_redirect?channel= link lets Slack pick the viewer's default
 * workspace (e.g. loke.slack.com), which is wrong when the app lives in another
 * one, so pin the team id.
 */
export function slackChannelUrl(env: Pick<Env, "SLACK_TEAM_ID">, channel: string): string {
  const team = env.SLACK_TEAM_ID;
  return team
    ? `https://app.slack.com/client/${encodeURIComponent(team)}/${encodeURIComponent(channel)}`
    : `https://slack.com/app_redirect?channel=${encodeURIComponent(channel)}`;
}

/** Fetch components + recent incidents (with their update timelines) from D1. */
/** Archived incidents (#624), newest archived first, for the list's "Show archived". */
export async function loadArchivedIncidents(env: Env, limit = 50): Promise<IncidentView[]> {
  const db = new D1Db(env.DB);
  const rows = await db.all<Incident>("SELECT * FROM incidents WHERE archived_at IS NOT NULL ORDER BY archived_at DESC LIMIT ?", [limit]);
  return toIncidentViews(env, db, rows);
}

export async function loadStatus(
  env: Env,
  session: Session,
): Promise<StatusPayload> {
  const db = new D1Db(env.DB);
  const sink = new InternalStatusSink(db);
  const components = await overlayIncidents(env, await sink.listComponents());

  // Recent incidents: unresolved first, then most-recent resolved.
  // Real and drill incidents are fetched separately so a burst of E2E drills
  // can never push real incidents off the page. The UI lists drills apart.
  const order = "ORDER BY (status != 'resolved') DESC, COALESCE(resolved_at, created_at) DESC";
  const incidents = [
    // Archived incidents (#624) are left out; "Show archived" loads them apart.
    ...(await db.all<Incident>(`SELECT * FROM incidents WHERE is_drill = 0 AND archived_at IS NULL ${order} LIMIT 25`)),
    ...(await db.all<Incident>(`SELECT * FROM incidents WHERE is_drill = 1 AND archived_at IS NULL ${order} LIMIT 10`)),
  ];
  const views = await toIncidentViews(env, db, incidents);

  return {
    viewer: { user_id: session.user_id, name: session.name },
    components,
    incidents: views,
    maintenance: await listMaintenance(env),
    // Every region, archived ones flagged, so old rows still show by name (#465).
    regions: allRegions().map((r) => ({ id: r.id, label: r.label, archived: r.archived })),
  };
}

function groupBy<T extends { incident_id: string }>(rows: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const list = m.get(r.incident_id);
    if (list) list.push(r);
    else m.set(r.incident_id, [r]);
  }
  return m;
}

/**
 * Full views for several incidents with ONE query per kind of data (not seven
 * per incident): the status page showed 35 incidents with about 250 sequential
 * D1 round trips and took 24 s (#252).
 */
async function toIncidentViews(env: Env, db: D1Db, incs: Incident[]): Promise<IncidentView[]> {
  if (incs.length === 0) return [];
  const ids = incs.map((i) => i.id);
  const ph = ids.map(() => "?").join(",");
  const earliest = incs.reduce((min, i) => (i.created_at < min ? i.created_at : min), incs[0].created_at);
  const now = new Date();
  const [updates, roles, pending, chans, links, messages, declares, windows, facts] = await Promise.all([
    db.all<IncidentUpdate & { incident_id: string }>(`SELECT * FROM incident_updates WHERE incident_id IN (${ph}) ORDER BY created_at DESC`, ids),
    db.all<RoleAssignment & { incident_id: string }>(`SELECT * FROM incident_roles WHERE incident_id IN (${ph}) ORDER BY role`, ids),
    db.all<PendingResolution & { incident_id: string }>(
      `SELECT incident_id, requested_by, requested_at, note FROM incident_resolution_requests WHERE incident_id IN (${ph}) AND confirmed_at IS NULL`,
      ids,
    ),
    db.all<{ incident_id: string; channel: string }>(`SELECT incident_id, channel FROM incident_channels WHERE incident_id IN (${ph})`, ids),
    db.all<ExternalLink & { incident_id: string }>(`SELECT * FROM incident_external_links WHERE incident_id IN (${ph}) ORDER BY created_at DESC`, ids),
    db.all<IncidentMessage & { incident_id: string }>(`SELECT * FROM incident_messages WHERE incident_id IN (${ph}) ORDER BY ts, created_at`, ids),
    db.all<{ target_id: string; actor: string; detail: string | null }>(
      `SELECT target_id, actor, detail FROM audit_log WHERE action = 'incident.declare' AND target_type = 'incident' AND target_id IN (${ph}) ORDER BY at DESC`,
      ids,
    ),
    // A hint, never a gate: a failed read shows no maintenance line.
    loadMaintenanceRows(env, earliest).catch((): MaintenanceWindowRow[] => []),
    db
      .all<{ incident_id: string; id: string; occurred_at: string; body: string; added_by: string; added_at: string }>(
        `SELECT incident_id, id, occurred_at, body, added_by, added_at FROM incident_facts WHERE incident_id IN (${ph}) ORDER BY occurred_at, added_at`,
        ids,
      )
      .catch(() => []),
  ]);
  const byDeclarer = new Map<string, string>();
  const byDeclaredSeverity = new Map<string, IncidentSeverity>();
  for (const d of declares) {
    // Oldest wins (rows are newest-first).
    byDeclarer.set(d.target_id, d.actor);
    byDeclaredSeverity.set(d.target_id, declaredSeverityOf(d.detail));
  }
  const byUpdates = groupBy(updates);
  const byRoles = groupBy(roles);
  const byLinks = groupBy(links);
  const byMessages = groupBy(messages);
  const byFacts = groupBy(facts);
  const byPending = new Map(pending.map((p) => [p.incident_id, p]));
  const byChan = new Map(chans.map((c) => [c.incident_id, c.channel]));
  return incs.map((inc) => {
    const channel = byChan.get(inc.id) ?? null;
    const p = byPending.get(inc.id);
    return {
      ...inc,
      regions: readRegions((inc as { regions?: string }).regions),
      components: readComponentIds((inc as { components?: string }).components),
      declared_by: byDeclarer.get(inc.id) ?? null,
      declared_severity: byDeclaredSeverity.get(inc.id) ?? null,
      updates: byUpdates.get(inc.id) ?? [],
      facts: (byFacts.get(inc.id) ?? []).map(({ incident_id: _i, ...f }) => f),
      roles: byRoles.get(inc.id) ?? [],
      pending_resolution: p ? { requested_by: p.requested_by, requested_at: p.requested_at, note: p.note } : null,
      channel,
      channel_url: channel ? slackChannelUrl(env, channel) : null,
      external_links: byLinks.get(inc.id) ?? [],
      messages: sortTranscript(byMessages.get(inc.id) ?? []),
      maintenance: maintenanceForIncident(windows, inc as Incident & { regions?: string; components?: string }, now),
    } as IncidentView;
  });
}

/**
 * The severity a declare audit row records. A declare with no severity chosen
 * used the default (SEV2); the same rule as the post-mortem's declared entry.
 */
function declaredSeverityOf(detail: string | null): IncidentSeverity {
  try {
    const sev = detail ? (JSON.parse(detail) as { severity?: unknown }).severity : undefined;
    return isIncidentSeverity(sev) ? sev : "sev2";
  } catch {
    return "sev2";
  }
}

/** One incident's full view (timeline, roles, channel, links, messages). */
async function toIncidentView(env: Env, db: D1Db, inc: Incident): Promise<IncidentView> {
  return (await toIncidentViews(env, db, [inc]))[0];
}

/**
 * Load any incident by id, including ones outside the status payload's recent
 * window (latest 25 real / 10 drills), so links to older incidents still open.
 */
export async function loadIncidentView(env: Env, id: string): Promise<IncidentView | null> {
  const db = new D1Db(env.DB);
  const inc = await db.get<Incident>("SELECT * FROM incidents WHERE id = ?", [id]);
  return inc ? toIncidentView(env, db, inc) : null;
}
