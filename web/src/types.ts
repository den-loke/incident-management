// Shapes returned by GET /api/status. Kept in step with the Worker's D1 model.
export type ComponentStatus =
  | "operational"
  | "degraded_performance"
  | "partial_outage"
  | "major_outage"
  | "under_maintenance";

export type IncidentStatus =
  | "investigating"
  | "identified"
  | "monitoring"
  | "resolved";

export type IncidentSeverity = "sev1" | "sev2" | "sev3" | "sev4";

/**
 * Short severity code per stored rank, in the workspace's scheme (#381).
 * Defaults to SEV1–3; applySeverityScheme() rewrites it in place at startup
 * from GET /api/severity-scheme, so every reader shows the right scale.
 */
export const SEVERITY_LABEL: Record<IncidentSeverity, string> = {
  sev1: "SEV1",
  sev2: "SEV2",
  sev3: "SEV3",
  sev4: "SEV3",
};

export interface SeverityTier {
  value: IncidentSeverity;
  code: string;
  /** e.g. "P0 · Major" */
  label: string;
  marker: "Engineering" | "Support";
  selectable: boolean;
  /** The team's definition of this tier (#383), once loaded: one line, and the full text. */
  short?: string;
  full?: string;
}
export interface SeveritySchemeView {
  scheme: "sev" | "p0" | "p1";
  name: string;
  tiers: SeverityTier[];
}

/** The tiers people can pick, worst first, each marked Engineering or Support. */
export const SEVERITY_TIERS: SeverityTier[] = [
  { value: "sev1", code: "SEV1", label: "SEV1 · Major", marker: "Engineering", selectable: true },
  { value: "sev2", code: "SEV2", label: "SEV2 · Partial", marker: "Engineering", selectable: true },
  { value: "sev3", code: "SEV3", label: "SEV3 · Minor", marker: "Support", selectable: true },
];

/** Apply the server's severity scheme (#381). Unknown shapes are ignored. */
export function applySeverityScheme(view: SeveritySchemeView | null | undefined): void {
  if (!view || !Array.isArray(view.tiers)) return;
  for (const t of view.tiers) {
    if (t.value in SEVERITY_LABEL) SEVERITY_LABEL[t.value] = t.code;
  }
  SEVERITY_TIERS.splice(0, SEVERITY_TIERS.length, ...view.tiers.filter((t) => t.selectable));
}

/** One tier on the severity definitions settings page (#383). */
export interface SeverityDefinitionTier {
  value: IncidentSeverity;
  code: string;
  label: string;
  marker: "Engineering" | "Support";
  short: string;
  full: string;
  default_short: string;
  default_full: string;
  customized: boolean;
  updated_by: string | null;
  updated_at: string | null;
}
export interface SeverityDefinitionsView {
  short_max: number;
  full_max: number;
  tiers: SeverityDefinitionTier[];
}

/**
 * Attach the team's severity definitions (#383) to SEVERITY_TIERS in place, so
 * every picker can show them. Called at startup and after an edit.
 */
export function applySeverityDefinitions(view: SeverityDefinitionsView | null | undefined): void {
  if (!view || !Array.isArray(view.tiers)) return;
  for (const d of view.tiers) {
    const t = SEVERITY_TIERS.find((x) => x.value === d.value);
    if (t) {
      t.short = d.short;
      t.full = d.full;
    }
  }
}

/** The full definition of a tier, if loaded (#383). */
export function severityDefinition(sev: string): string | undefined {
  return SEVERITY_TIERS.find((t) => t.value === sev)?.full;
}

export type RoutingPath = "internal" | "external" | "support";
// Responses (#366), mirrors src/status/types.ts: the response is derived from
// the routing path and severity; SEV1/SEV2 always get a Full response.
export type IncidentResponse = "full" | "support_led";
export const RESPONSE_LABEL: Record<IncidentResponse, string> = {
  full: "Full response",
  support_led: "Support-led",
};
export const RESPONSE_MEANING: Record<IncidentResponse, string> = {
  full: "Engineering Lead and Support Lead.",
  support_led: "Support Lead only, nobody paged.",
};
export const ROUTE_REASON_LABEL: Record<RoutingPath, string | null> = {
  internal: null,
  external: "Partner outage",
  support: "Minor",
};
export function needsFullResponse(severity: IncidentSeverity | null | undefined): boolean {
  return severity === "sev1" || severity === "sev2";
}
export function responseFor(path: RoutingPath | null | undefined, severity: IncidentSeverity | null | undefined): IncidentResponse {
  return (path ?? "internal") === "internal" || needsFullResponse(severity) ? "full" : "support_led";
}
/** "Full response · Partner outage", "Support-led · Minor", "Full response". */
export function responseLabel(path: RoutingPath | null | undefined, severity: IncidentSeverity | null | undefined): string {
  const reason = ROUTE_REASON_LABEL[path ?? "internal"];
  const label = RESPONSE_LABEL[responseFor(path, severity)];
  return reason ? `${label} · ${reason}` : label;
}
/** The route as chosen (at SEV3), for pickers, filters and reports. */
export const ROUTING_PATH_LABEL: Record<RoutingPath, string> = {
  internal: "Full response",
  external: "Support-led · Partner outage",
  support: "Support-led · Minor",
};
export const FULL_RESPONSE_REQUIRED = "SEV1 and SEV2 always get a Full response.";

// --- Response teams (GET /api/teams) — linked Slack user groups, or the
// app-managed fallback list when no Slack group is usable ---
export interface Team {
  key: "engineering" | "support" | "stakeholders";
  label: string;
  usergroup_id: string | null;
  members: string[];
  configured: boolean;
  source: "slack" | "app";
}

/** A drill team: used only by drills, always managed in the app. */
export interface DrillTeam {
  key: "engineering" | "support" | "stakeholders";
  label: string;
  members: string[];
  phones: Record<string, string | null>;
}

export interface Component {
  id: string;
  name: string;
  status: ComponentStatus;
  updated_at: string;
  /** Order on the status page and in pickers (#465). */
  position?: number;
  /** Set when archived (#465): not pickable, still named where already used. */
  archived_at?: string | null;
  /** The open incident pulling this component down, when there is one. */
  incident?: { id: string; name: string };
}

export interface IncidentUpdate {
  id: string;
  incident_id: string;
  body: string;
  status: IncidentStatus;
  created_at: string;
}

export interface ExternalLink {
  id: string;
  incident_id: string;
  provider: string;
  external_key: string;
  url: string;
  created_by: string | null;
  created_at: string;
}

export interface IncidentMessage {
  id: string;
  incident_id: string;
  kind: "human" | "bot";
  slack_user_id: string | null;
  text: string;
  ts: string;
  created_at: string;
}

export interface IncidentMaintenance {
  id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  in_progress: boolean;
}

export interface Incident {
  id: string;
  name: string;
  status: IncidentStatus;
  severity: IncidentSeverity;
  routing_path: RoutingPath;
  /** Affected regions; [] = all regions. */
  regions?: RegionId[];
  /** Affected status-page components (ids); [] = none marked. */
  components?: string[];
  /** 1 for E2E/practice drills: listed apart from real incidents, never on the status overview. */
  is_drill?: number;
  /** Set when one person force closed it (#557): left out of metrics, no post-mortem. */
  force_closed_at?: string | null;
  /** Archived (#624): out of the default lists; nothing deleted. */
  archived_at?: string | null;
  archived_by?: string | null;
  force_closed_by?: string | null;
  force_close_reason?: string | null;
  force_close_note?: string | null;
  created_at: string;
  resolved_at: string | null;
  identified_at: string | null;
  closed_at: string | null;
  last_updated_at: string | null;
  /** Check-back time of a Monitoring soak (Monitoring never gets update reminders). */
  monitoring_until?: string | null;
  /** Who declared it (audit actor), or null for older incidents. */
  declared_by?: string | null;
  /** When the problem really began, if set (#606); at or before created_at. */
  started_at?: string | null;
  /** Audit actor who set started_at. */
  started_at_by?: string | null;
  /** Severity at declare time, or null when unknown (older incidents). */
  declared_severity?: string | null;
  /** Planned maintenance overlapping this incident, or ended in the hour before it. */
  maintenance?: IncidentMaintenance[];
  updates: IncidentUpdate[];
  /** Timeline facts (#600): things recorded as happening at a time, oldest first. */
  facts?: IncidentFact[];
  roles: RoleAssignment[];
  pending_resolution: PendingResolution | null;
  channel: string | null;
  /** Browser link to the channel in our workspace; prefer this over building one. */
  channel_url?: string | null;
  external_links?: ExternalLink[];
  messages?: IncidentMessage[];
}

export type IncidentRole = "engineering_lead" | "customer_support_lead";

export const ROLE_LABEL: Record<IncidentRole, string> = {
  engineering_lead: "Engineering Lead",
  customer_support_lead: "Customer Support Lead",
};

/** The roles an incident has, in display order. Mirrors rolesFor in
 * src/roles/service.ts: a Support-led incident only has a Customer Support
 * Lead, as the Slack card shows (#160, #366). */
export function rolesFor(path: RoutingPath, severity: IncidentSeverity | null | undefined): IncidentRole[] {
  return responseFor(path, severity) === "full" ? ["engineering_lead", "customer_support_lead"] : ["customer_support_lead"];
}

export interface RoleAssignment {
  incident_id: string;
  role: IncidentRole;
  slack_user_id: string;
  assigned_at: string;
}

export interface PendingResolution {
  requested_by: string;
  requested_at: string;
  note: string | null;
}

export interface Viewer {
  user_id: string;
  name: string;
}

export interface StatusResponse {
  viewer: Viewer;
  components: Component[];
  incidents: Incident[];
  maintenance: MaintenanceWindow[];
  /** Slack user id → display name, for rendering @mentions as names. */
  user_names?: Record<string, string>;
}

export type MaintenanceStatus = "scheduled" | "active" | "completed" | "cancelled";
export interface MaintenanceWindow {
  id: string;
  title: string;
  body: string | null;
  components: string[];
  /** Affected regions; [] = all regions. */
  regions?: RegionId[];
  starts_at: string;
  ends_at: string;
  status: MaintenanceStatus;
  created_at: string;
}
export const MAINTENANCE_LABEL: Record<MaintenanceStatus, string> = {
  scheduled: "Scheduled",
  active: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
};

// --- Insights (GET /api/insights) ---
export interface InsightsBucket {
  key: string;
  count: number;
  mttr_seconds: number | null;
  mtta_seconds: number | null;
}
export interface InsightsMonthPoint {
  month: string;
  opened: number;
  resolved: number;
}
export interface Insights {
  from: string;
  to: string;
  total_opened: number;
  by_severity: InsightsBucket[];
  by_routing_path: InsightsBucket[];
  by_month: InsightsMonthPoint[];
  open_action_items: number;
  overall_mttr_seconds: number | null;
  overall_mtta_seconds: number | null;
}

// --- Follow-ups + history (GET /api/followups, /api/history) ---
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
  /** The response in force: the routing path, raised to Full at SEV1/SEV2. */
  response: "full" | "support_led";
  response_label: string;
  created_at: string;
  resolved_at: string | null;
  has_postmortem: boolean;
  open_action_items: number;
}

export const COMPONENT_LABEL: Record<ComponentStatus, string> = {
  operational: "Operational",
  degraded_performance: "Degraded",
  partial_outage: "Partial outage",
  major_outage: "Major outage",
  under_maintenance: "Maintenance",
};

export const INCIDENT_LABEL: Record<IncidentStatus, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

// --- On-call section (GET /api/oncall) ---
export interface OncallResponder {
  id: string;
  name: string;
  phone: string | null;
  active: number;
  sort_order: number;
}

export interface OncallEscalationTrailRow {
  level: number;
  target: string;
  channel: string; // 'slack' | 'sms' | 'voice'
  delivery_status: "delivered" | "failed" | "pending";
  fired_at: string;
  acked_at: string | null;
  acked_by: string | null;
}

export interface OncallOpenAlert {
  id: string;
  title: string;
  body: string | null;
  severity: string | null;
  status: "firing" | "ack" | "resolved";
  incident_id: string | null;
  /** "external" alerts post a notice and page nobody, so there is nothing to ack (#469). */
  route?: "internal" | "external";
  received_at: string;
  trail: OncallEscalationTrailRow[];
}

export interface OncallRotationShift {
  id: string;
  responder: string;
  responder_name: string | null;
  starts_at: string;
  ends_at: string;
  is_override: number;
}

export interface OncallEscalationPathStep {
  level: number;
  title: string;
  detail: string;
  wait_minutes: number | null;
}
export interface OncallEscalationPath {
  ack_timeout_minutes: number;
  fallback_channel: string | null;
  manager: string | null;
  steps: OncallEscalationPathStep[];
}
export interface OncallEscalationEvent {
  id: string;
  alert_id: string;
  alert_title: string;
  alert_status: "firing" | "ack" | "resolved";
  incident_id: string | null;
  level: number;
  target: string;
  channel: string;
  delivery_status: "delivered" | "failed" | "pending";
  fired_at: string;
  acked_at: string | null;
  acked_by: string | null;
}

export interface OncallSection {
  now: OncallResponder | null;
  next: OncallResponder | null;
  /** The shift that puts `now` on call; its end is when the card says "until" (#764). */
  current_shift?: OncallRotationShift | null;
  /** When `next` takes over; null when `next` is only the paging backup. */
  next_at?: string | null;
  responders: OncallResponder[];
  upcoming: OncallRotationShift[];
  open_alerts: OncallOpenAlert[];
  path: OncallEscalationPath;
  escalation_events: OncallEscalationEvent[];
  /** Fixed rotation shape (length in days, hand-over time and zone). */
  rotation?: { days: number; tz: string; changeover: string };
  user_names?: Record<string, string>;
}

export interface Region {
  id: string;
  label: string;
  /** Archived (#465): not pickable, still named on incidents that have it. */
  archived?: boolean;
}

/**
 * The team's regions in order (#465), archived ones included. Starts as the
 * seeded defaults and is replaced from /api/lists/regions at start-up (and by
 * the settings page after an edit), so every picker shows the same list.
 */
export const REGIONS: Region[] = [
  { id: "au", label: "Australia" },
  { id: "sg", label: "Singapore" },
  { id: "uk", label: "UK" },
  { id: "us", label: "USA" },
];
export type RegionId = string;

/** Replace the region list in place from the API's items; anything malformed is ignored. */
export function applyRegions(view: { items?: unknown } | null | undefined): void {
  const items = view?.items;
  if (!Array.isArray(items) || items.length === 0) return;
  const next: Region[] = [];
  for (const i of items as Array<{ id?: unknown; label?: unknown; archived?: unknown }>) {
    if (typeof i?.id === "string" && typeof i.label === "string") next.push({ id: i.id, label: i.label, archived: Boolean(i.archived) });
  }
  if (next.length) REGIONS.splice(0, REGIONS.length, ...next);
}

/** The regions people can pick now. */
export function activeRegions(): Region[] {
  return REGIONS.filter((r) => !r.archived);
}

/**
 * Whether this install runs drills only (#547). Read once at startup from
 * GET /api/app-mode; the web app then says so and locks declares to drills.
 */
export const APP_MODE = { drillsOnly: false };

export function applyAppMode(view: { drills_only?: unknown } | null | undefined): void {
  APP_MODE.drillsOnly = view?.drills_only === true;
}

/** Force-close reasons (#557), as the server takes them. */
export const FORCE_CLOSE_REASONS: { key: string; label: string }[] = [
  { key: "accidental", label: "Accidental trigger" },
  { key: "not_real", label: "Not a real incident" },
  { key: "duplicate", label: "Duplicate" },
  { key: "other", label: "Other" },
];

/** A stored severity as the workspace's code ("P0"), any other value upper-cased (#564). */
export function sevCode(v: string | null | undefined): string {
  if (!v) return "";
  return v in SEVERITY_LABEL ? SEVERITY_LABEL[v as IncidentSeverity] : v.toUpperCase();
}

/** A timeline fact (#600): something recorded as happening at occurred_at. */
export interface IncidentFact {
  id: string;
  occurred_at: string;
  body: string;
  /** Audit actor: slack:U…, web:U…, claude:U…, mcp:<agent>. */
  added_by: string;
  added_at: string;
}
