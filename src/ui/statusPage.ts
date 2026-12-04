// Status payload for the SPA. Reads the InternalStatusSink D1 tables (source of
// truth) and returns a JSON-serializable snapshot. See docs/ARCHITECTURE.md §5–6.
// The React SPA (web/) renders this; the Worker no longer renders HTML.

import { REGIONS, readRegions, type RegionId } from "../regions";
import { D1Db } from "../status/d1";
import { InternalStatusSink } from "../status/internalSink";
import type { Component, Incident, IncidentUpdate } from "../status/types";
import type { Env } from "../env";
import type { Session } from "../auth/session";
import { RoleStore } from "../roles/store";
import type { RoleAssignment } from "../roles/types";
import { listMaintenance, type MaintenanceWindow } from "../maintenance/service";
import { listIncidentLinks, type ExternalLink } from "../incidents/externalLinks";
import { listIncidentMessages, type IncidentMessage } from "../incidents/messages";

export interface PendingResolution {
  requested_by: string;
  requested_at: string;
  note: string | null;
}

export interface IncidentView extends Omit<Incident, "regions"> {
  /** Affected regions; [] = all regions. */
  regions: RegionId[];
  updates: IncidentUpdate[];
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
}

export interface StatusPayload {
  viewer: { user_id: string; name: string };
  components: Component[];
  incidents: IncidentView[];
  maintenance: MaintenanceWindow[];
  /** The fixed region list, for pickers and labels. */
  regions: { id: string; label: string }[];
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
export async function loadStatus(
  env: Env,
  session: Session,
): Promise<StatusPayload> {
  const db = new D1Db(env.DB);
  const sink = new InternalStatusSink(db);
  const components = await sink.listComponents();

  // Recent incidents: unresolved first, then most-recent resolved.
  // Real and drill incidents are fetched separately so a burst of E2E drills
  // can never push real incidents off the page. The UI lists drills apart.
  const order = "ORDER BY (status != 'resolved') DESC, COALESCE(resolved_at, created_at) DESC";
  const incidents = [
    ...(await db.all<Incident>(`SELECT * FROM incidents WHERE is_drill = 0 ${order} LIMIT 25`)),
    ...(await db.all<Incident>(`SELECT * FROM incidents WHERE is_drill = 1 ${order} LIMIT 10`)),
  ];
  const views = await toIncidentViews(env, db, incidents);

  return {
    viewer: { user_id: session.user_id, name: session.name },
    components,
    incidents: views,
    maintenance: await listMaintenance(env),
    regions: REGIONS.map((r) => ({ id: r.id, label: r.label })),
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
  const [updates, roles, pending, chans, links, messages] = await Promise.all([
    db.all<IncidentUpdate & { incident_id: string }>(`SELECT * FROM incident_updates WHERE incident_id IN (${ph}) ORDER BY created_at DESC`, ids),
    db.all<RoleAssignment & { incident_id: string }>(`SELECT * FROM incident_roles WHERE incident_id IN (${ph}) ORDER BY role`, ids),
    db.all<PendingResolution & { incident_id: string }>(
      `SELECT incident_id, requested_by, requested_at, note FROM incident_resolution_requests WHERE incident_id IN (${ph}) AND confirmed_at IS NULL`,
      ids,
    ),
    db.all<{ incident_id: string; channel: string }>(`SELECT incident_id, channel FROM incident_channels WHERE incident_id IN (${ph})`, ids),
    db.all<ExternalLink & { incident_id: string }>(`SELECT * FROM incident_external_links WHERE incident_id IN (${ph}) ORDER BY created_at DESC`, ids),
    db.all<IncidentMessage & { incident_id: string }>(`SELECT * FROM incident_messages WHERE incident_id IN (${ph}) ORDER BY ts, created_at`, ids),
  ]);
  const byUpdates = groupBy(updates);
  const byRoles = groupBy(roles);
  const byLinks = groupBy(links);
  const byMessages = groupBy(messages);
  const byPending = new Map(pending.map((p) => [p.incident_id, p]));
  const byChan = new Map(chans.map((c) => [c.incident_id, c.channel]));
  return incs.map((inc) => {
    const channel = byChan.get(inc.id) ?? null;
    const p = byPending.get(inc.id);
    return {
      ...inc,
      regions: readRegions((inc as { regions?: string }).regions),
      updates: byUpdates.get(inc.id) ?? [],
      roles: byRoles.get(inc.id) ?? [],
      pending_resolution: p ? { requested_by: p.requested_by, requested_at: p.requested_at, note: p.note } : null,
      channel,
      channel_url: channel ? slackChannelUrl(env, channel) : null,
      external_links: byLinks.get(inc.id) ?? [],
      messages: byMessages.get(inc.id) ?? [],
    } as IncidentView;
  });
}

/** One incident's full view (timeline, roles, channel, links, messages). */
async function toIncidentView(env: Env, db: D1Db, inc: Incident): Promise<IncidentView> {
  const updates = await db.all<IncidentUpdate>(
    "SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY created_at DESC",
    [inc.id],
  );
  const roles = await new RoleStore(db).list(inc.id);
  const pending = await db.get<PendingResolution>(
    "SELECT requested_by, requested_at, note FROM incident_resolution_requests WHERE incident_id = ? AND confirmed_at IS NULL",
    [inc.id],
  );
  const chan = await db.get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [inc.id],
  );
  return {
    ...inc,
    regions: readRegions((inc as { regions?: string }).regions),
    updates,
    roles,
    pending_resolution: pending ?? null,
    channel: chan?.channel ?? null,
    channel_url: chan?.channel ? slackChannelUrl(env, chan.channel) : null,
    external_links: await listIncidentLinks(env, inc.id),
    messages: await listIncidentMessages(db, inc.id),
  };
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
