// Status model types. Mirror the SQL CHECK constraints 1:1 (see migrations/0001_init.sql)
// and Statuspage's own component/incident vocabularies. See docs/ARCHITECTURE.md §5.

export const COMPONENT_STATUSES = [
  "operational",
  "degraded_performance",
  "partial_outage",
  "major_outage",
  "under_maintenance",
] as const;
export type ComponentStatus = (typeof COMPONENT_STATUSES)[number];

export const INCIDENT_STATUSES = [
  "investigating",
  "identified",
  "monitoring",
  "resolved",
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export function isIncidentStatus(v: unknown): v is IncidentStatus {
  return typeof v === "string" && (INCIDENT_STATUSES as readonly string[]).includes(v);
}

// Stored severity ranks (worst first). A workspace shows them through one of a
// few preset schemes (#381, src/status/severityScheme.ts): SEV1–3 (default),
// P0–P3 or P1–P4. sev4 is the lowest tier of the P schemes; it behaves like
// sev3 (minor) and reads as SEV3 in the SEV scheme.
export const INCIDENT_SEVERITIES = ["sev1", "sev2", "sev3", "sev4"] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];
/**
 * Display label per stored rank, for the workspace's scheme. Defaults to the
 * SEV1–3 scheme; configureSeverityScheme() rewrites the values in place at
 * the Worker's entry points, so every caller indexing it shows the right scale.
 */
export const SEVERITY_LABEL: Record<IncidentSeverity, string> = {
  sev1: "SEV1 · Major",
  sev2: "SEV2 · Partial",
  sev3: "SEV3 · Minor",
  sev4: "SEV3 · Minor",
};
/** Rank for comparisons (higher = worse). */
export const SEVERITY_RANK: Record<IncidentSeverity, number> = {
  sev1: 3,
  sev2: 2,
  sev3: 1,
  sev4: 0,
};

/** Type guard: is this an incident severity string? */
export function isIncidentSeverity(v: unknown): v is IncidentSeverity {
  return typeof v === "string" && (INCIDENT_SEVERITIES as readonly string[]).includes(v);
}

// Fixed set of incident ROUTING PATHS (single-tenant — not a routing-rule builder).
// The path is the incident's SHAPE, chosen at declare:
//   internal = our own systems, full response (both roles, on-call engaged).
//   external = an upstream/partner issue we mostly COMMUNICATE (Support Lead only,
//              no Engineering Lead, no on-call page).
//   support  = ours, but minor and needs no Engineering: tracked and reported,
//              Support Lead only, no on-call page (#202).
export const ROUTING_PATHS = ["internal", "external", "support"] as const;
export type RoutingPath = (typeof ROUTING_PATHS)[number];
export function isRoutingPath(v: unknown): v is RoutingPath {
  return typeof v === "string" && (ROUTING_PATHS as readonly string[]).includes(v);
}

// RESPONSES (#366): what people see. Two responses, derived from the stored
// routing path and the severity (no migration):
//   Full response = Engineering Lead + Customer Support Lead. Any `internal`
//                   incident, and ANY incident at SEV1/SEV2 (even a partner's,
//                   because we may need workarounds).
//   Support-led   = Customer Support Lead only, nobody paged. `external` or
//                   `support` at SEV3.
// The path's REASON ("Partner outage", "Minor") is shown beside the response
// and changes nothing.
export const INCIDENT_RESPONSES = ["full", "support_led"] as const;
export type IncidentResponse = (typeof INCIDENT_RESPONSES)[number];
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
/** Severities that always get a Full response. */
export function needsFullResponse(severity: IncidentSeverity | null | undefined): boolean {
  return severity === "sev1" || severity === "sev2";
}
/** The response an incident gets: its path, raised to Full at SEV1/SEV2. */
export function responseFor(
  path: RoutingPath | null | undefined,
  severity: IncidentSeverity | null | undefined,
): IncidentResponse {
  return (path ?? "internal") === "internal" || needsFullResponse(severity) ? "full" : "support_led";
}
/** "Full response · Partner outage", "Support-led · Minor", "Full response". */
export function responseLabel(
  path: RoutingPath | null | undefined,
  severity: IncidentSeverity | null | undefined,
): string {
  const reason = ROUTE_REASON_LABEL[path ?? "internal"];
  const label = RESPONSE_LABEL[responseFor(path, severity)];
  return reason ? `${label} · ${reason}` : label;
}
/**
 * The response in force, as fields an API or agent result can carry (#376):
 * `response` is "full" / "support_led", `response_label` is what Slack and the
 * web UI show, e.g. "Full response · Partner outage".
 */
export function responseFields(
  path: RoutingPath | null | undefined,
  severity: IncidentSeverity | null | undefined,
): { response: IncidentResponse; response_label: string } {
  return { response: responseFor(path, severity), response_label: responseLabel(path, severity) };
}
/** The route as chosen (at SEV3), e.g. for pickers and reports. */
export const ROUTING_PATH_LABEL: Record<RoutingPath, string> = {
  internal: RESPONSE_LABEL.full,
  external: `${RESPONSE_LABEL.support_led} · ${ROUTE_REASON_LABEL.external}`,
  support: `${RESPONSE_LABEL.support_led} · ${ROUTE_REASON_LABEL.support}`,
};
// The refusal for a Support-led route at the top tiers is fullResponseRequired()
// in status/severityScheme.ts, in the active scheme's codes (#564).

export interface Component {
  id: string;
  name: string;
  status: ComponentStatus;
  updated_at: string;
  /** Order on the status page and in pickers (#465). */
  position?: number;
  /** Set when archived (#465): hidden from pickers, still named where already used. */
  archived_at?: string | null;
}

export interface Incident {
  id: string;
  name: string;
  status: IncidentStatus;
  severity: IncidentSeverity;
  routing_path: RoutingPath;
  created_at: string;
  resolved_at: string | null;
  /** First time status reached 'identified' (or beyond); null if never. */
  identified_at: string | null;
  /** When the incident was closed. Mirrors resolved_at today; kept distinct. */
  closed_at: string | null;
  /** Bumped on every status change / appended update. Never null after 0015. */
  last_updated_at: string | null;
  /** When the problem really began, if someone set it (#606); before or at created_at. */
  started_at?: string | null;
  started_at_by?: string | null;
  /** Archived (#624): left out of the default lists; nothing deleted. */
  archived_at?: string | null;
  archived_by?: string | null;
}

/** Status rank for lifecycle comparisons (monotonic forward progression). */
export const STATUS_RANK: Record<IncidentStatus, number> = {
  investigating: 0,
  identified: 1,
  monitoring: 2,
  resolved: 3,
};

export interface IncidentUpdate {
  id: string;
  incident_id: string;
  body: string;
  status: IncidentStatus;
  created_at: string;
  /** 'update' for a posted update or summary; 'event' for a line the app records (#602). */
  kind?: "update" | "event";
}

export interface OpenIncidentInput {
  id?: string; // generated if omitted
  name: string;
  status?: IncidentStatus; // defaults to "investigating"
  severity?: IncidentSeverity; // defaults to "sev2"
  routingPath?: RoutingPath; // defaults to "internal"
  body?: string; // optional first update
  drill?: boolean; // a practice run: flagged in the insert, so it never counts as real (#685)
}
