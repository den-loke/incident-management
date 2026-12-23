/// <reference types="@cloudflare/workers-types" />
// Single-incident read helpers. Backs the per-incident MCP tools (get_incident,
// get_incident_timeline, get_draft_report_data) and is reusable by any surface
// that needs ONE incident's detail without loading the whole status payload.
// Read-only, pure over the Db port.

import { readRegions, regionsLabel } from "./regions";
import { readComponentIds } from "./incidentComponents";
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { responseFields, type Incident, type IncidentResponse, type IncidentUpdate } from "../status/types";
import { PostmortemStore } from "../postmortem/store";
import type { PostmortemWithItems } from "../postmortem/types";
import { deriveDurationsSeconds } from "./durations";
import { slackChannelUrl } from "../ui/statusPage";
import { declaredEntry } from "../postmortem/service";

/**
 * A timeline entry. `event: "opened"` marks the entry for the incident being
 * opened (#594): built from the incident record and the declare's audit row
 * when the timeline is read, so every incident has it, old ones included,
 * with no stored row. Same wording as the post-mortem draft's input.
 */
export type TimelineUpdate = IncidentUpdate & { event?: "opened" };

/** "Incident declared by <@U1> as P1 (Full response)." at the incident's created_at. */
async function openedEntry(db: D1Db, incident: Incident): Promise<TimelineUpdate> {
  const d = await declaredEntry(db, incident);
  return {
    id: `${incident.id}:opened`,
    incident_id: incident.id,
    body: d.body,
    // Every incident opens investigating; `event` says what this entry is.
    status: "investigating",
    created_at: incident.created_at,
    event: "opened",
  };
}

export interface IncidentDetail extends Incident {
  /** The timeline: the opened entry first, then the posted updates (#594). */
  updates: TimelineUpdate[];
  channel: string | null;
  /** Link to the channel in our workspace (team id pinned). */
  channel_url: string | null;
  /** The response in force: the routing path, raised to Full at SEV1/SEV2 (#376). */
  response: IncidentResponse;
  /** As Slack and the web UI show it, e.g. "Full response · Minor". */
  response_label: string;
  /** Affected regions; [] = all regions. */
  regions: string[];
  regions_label: string;
  /** Affected status-page component ids; [] = none. */
  components: string[];
  /** Derived durations in seconds (null when the endpoint isn't reached yet). */
  durations: {
    total_seconds: number | null;
    time_to_identify_seconds: number | null;
    time_to_resolve_seconds: number | null;
  };
}

/** One incident with its timeline, channel, and derived durations. Null if unknown. */
export async function getIncidentDetail(
  env: Env,
  incidentId: string,
): Promise<IncidentDetail | null> {
  const db = new D1Db(env.DB);
  const incident = await db.get<Incident>("SELECT * FROM incidents WHERE id = ?", [incidentId]);
  if (!incident) return null;
  const updates = await db.all<IncidentUpdate>(
    "SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY created_at",
    [incidentId],
  );
  const chan = await db.get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return {
    ...incident,
    ...responseFields(incident.routing_path, incident.severity),
    // Stored as JSON; [] = all regions.
    regions: readRegions((incident as { regions?: string }).regions),
    regions_label: regionsLabel(readRegions((incident as { regions?: string }).regions)),
    // Stored as a JSON string; hand out the list, like regions (#319).
    components: readComponentIds((incident as { components?: string | null }).components),
    updates: [await openedEntry(db, incident), ...updates],
    channel: chan?.channel ?? null,
    channel_url: chan?.channel ? slackChannelUrl(env, chan.channel) : null,
    durations: deriveDurationsSeconds(incident),
  };
}

// Columns the app keeps for its own scheduling (reminders, catch-ups, drill
// retention). They mean nothing to an agent reading an incident.
const INTERNAL_FIELDS = [
  "last_catch_up_ts",
  "last_catch_up_at",
  "soak_prompted_at",
  "soak_prompt_ts",
  "last_reminded_at",
  "reminder_count",
  "keep_until",
] as const;

/** The detail as an agent should see it: internal bookkeeping columns removed. */
export function agentIncidentView(detail: IncidentDetail): IncidentDetail {
  const out: Record<string, unknown> = { ...detail };
  for (const f of INTERNAL_FIELDS) delete out[f];
  return out as unknown as IncidentDetail;
}

/** Just the timeline (the opened entry, then updates, chronological) for one incident. Null if unknown. */
export async function getIncidentTimeline(
  env: Env,
  incidentId: string,
): Promise<TimelineUpdate[] | null> {
  const db = new D1Db(env.DB);
  const incident = await db.get<Incident>("SELECT * FROM incidents WHERE id = ?", [incidentId]);
  if (!incident) return null;
  const updates = await db.all<IncidentUpdate>(
    "SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY created_at",
    [incidentId],
  );
  return [await openedEntry(db, incident), ...updates];
}

export interface DraftReportData {
  incident: IncidentDetail;
  postmortem: PostmortemWithItems | null;
}

/** Everything needed to draft/write an incident report: detail + timeline +
 * the (auto-drafted or edited) post-mortem with its action items. Null if the
 * incident is unknown. */
export async function getDraftReportData(
  env: Env,
  incidentId: string,
): Promise<DraftReportData | null> {
  const incident = await getIncidentDetail(env, incidentId);
  if (!incident) return null;
  const postmortem = await new PostmortemStore(new D1Db(env.DB)).get(incidentId);
  return { incident, postmortem };
}
