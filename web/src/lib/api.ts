import type { StatusResponse, IncidentStatus, Incident } from "@/types";

export class UnauthorizedError extends Error {}

/** Fetch the status payload. Throws UnauthorizedError on 401 so the app can show login. */
export async function fetchStatus(): Promise<StatusResponse> {
  const res = await fetch("/api/status", {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (res.status === 401) throw new UnauthorizedError("not signed in");
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()) as StatusResponse;
}

/**
 * Fetch one incident by id, for incidents older than the status payload's
 * recent window. Resolves null when it doesn't exist.
 */
export async function fetchIncident(
  id: string,
): Promise<{ incident: Incident; user_names?: Record<string, string> } | null> {
  const res = await fetch(`/api/incidents/${encodeURIComponent(id)}`, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (res.status === 401) throw new UnauthorizedError("not signed in");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`incident ${res.status}`);
  return (await res.json()) as { incident: Incident; user_names?: Record<string, string> };
}

async function postJson(path: string, body: unknown): Promise<void> {
  await postJsonWarning(path, body);
}

/** POST JSON. Resolves to the server's message when it did the work but adds a warning. */
async function postJsonWarning(path: string, body: unknown): Promise<string | undefined> {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = `request failed (${res.status})`;
    try {
      const j = (await res.json()) as { error?: string; message?: string };
      if (j?.message) detail = j.message;
      else if (j?.error) detail = j.error;
    } catch {
      /* ignore */
    }
    throw new Error(detail);
  }
  const ok = (await res.json().catch(() => null)) as { warning?: string; message?: string } | null;
  return ok?.warning ? ok.message : undefined;
}

export function declareIncident(
  name: string,
  body?: string,
  severity?: string,
  routingPath?: string,
  regions?: string[],
  components?: string[],
  drill?: { page: boolean },
): Promise<string | undefined> {
  return postJsonWarning("/api/incidents", {
    name,
    body,
    severity,
    routing_path: routingPath,
    regions,
    components,
    ...(drill ? { drill: true, page: drill.page } : {}),
  });
}

/** Page the drill on-call for a drill (Slack, then SMS and a call). */
export function pageDrillOnCall(incidentId: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/drill/page`, {});
}

/** Set which status-page components an open incident affects ([] = none marked). */
export function setIncidentComponents(incidentId: string, components: string[], base?: string[]): Promise<void> {
  // `base` is the list the editor started from, so only this person's change is applied (#792).
  return reqJson(`/api/incidents/${encodeURIComponent(incidentId)}/components`, "PUT", {
    components,
    ...(base ? { base_components: base } : {}),
  });
}

/** Set an incident's affected regions ([] = all regions). */
export function setIncidentRegions(incidentId: string, regions: string[], base?: string[]): Promise<void> {
  return reqJson(`/api/incidents/${encodeURIComponent(incidentId)}/regions`, "PUT", {
    regions,
    ...(base ? { base_regions: base } : {}),
  });
}

export function createIncidentJira(incidentId: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/jira`, {});
}
export function linkIncidentJira(incidentId: string, key: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/jira/link`, { key });
}

export function claimRole(incidentId: string, role: string): Promise<void> {
  return fetch(`/api/incidents/${encodeURIComponent(incidentId)}/roles`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role }),
  }).then((r) => {
    if (!r.ok) throw new Error(`request failed (${r.status})`);
  });
}

export function setRoutingPath(incidentId: string, routing_path: string): Promise<void> {
  return fetch(`/api/incidents/${encodeURIComponent(incidentId)}/routing`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ routing_path }),
  }).then(async (r) => {
    if (r.ok) return;
    // Say why a Support-led choice at SEV1/SEV2 was refused (#366).
    const body = (await r.json().catch(() => null)) as { message?: string } | null;
    throw new Error(body?.message ?? `request failed (${r.status})`);
  });
}

export function setSeverity(incidentId: string, severity: string): Promise<void> {
  return fetch(`/api/incidents/${encodeURIComponent(incidentId)}/severity`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ severity }),
  }).then((r) => {
    if (!r.ok) throw new Error(`request failed (${r.status})`);
  });
}

/**
 * Post an update. Resolves to a warning message when the update was saved but
 * couldn't be posted to the incident's Slack channel (#452), else undefined.
 */
export async function postUpdate(
  incidentId: string,
  body: string,
  status?: IncidentStatus,
): Promise<string | undefined> {
  const res = await fetch(`/api/incidents/${encodeURIComponent(incidentId)}/updates`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body, status }),
  });
  let j: { error?: string; message?: string; warning?: string } | undefined;
  try {
    j = (await res.json()) as typeof j;
  } catch {
    /* not JSON */
  }
  if (!res.ok) throw new Error(j?.message ?? j?.error ?? `request failed (${res.status})`);
  return j?.warning ? (j.message ?? "Update saved, but it couldn't be posted to Slack.") : undefined;
}

/** Resolves to a warning when the request was saved but its card didn't reach Slack (#580). */
export function requestResolve(incidentId: string, body?: string): Promise<string | undefined> {
  return postJsonWarning(`/api/incidents/${encodeURIComponent(incidentId)}/resolve`, {
    body,
  });
}

/** Force close an accidental incident without a second person (#557). */
export function forceClose(incidentId: string, reason: string, note?: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/force-close`, { reason, note });
}

/** Set (ISO) or clear (null) when the problem really began (#606). */
export function setStartedAt(incidentId: string, startedAt: string | null): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/started-at`, { started_at: startedAt });
}

/** Record a fact on the timeline at the time it happened (#600). */
export function addFact(incidentId: string, occurredAt: string, fact: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/facts`, { occurred_at: occurredAt, fact });
}

export function confirmResolve(incidentId: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/resolve/confirm`, {});
}

// --- Post-mortems ---

export interface ActionItem {
  id: string;
  description: string;
  owner: string | null;
  owner_slack_id?: string | null;
  due_at?: string | null;
  done: boolean;
  jira_key: string | null;
}
export interface Postmortem {
  id: string;
  incident_id: string;
  status: "draft" | "published";
  summary: string;
  impact: string;
  root_cause: string;
  contributing_factors: string;
  published_at: string | null;
  updated_at?: string;
  action_items: ActionItem[];
}
export interface PostmortemEdit {
  summary: string;
  impact: string;
  root_cause: string;
  contributing_factors: string;
  /** `id` is set for items that already exist, so rewording one keeps its owner, due date and progress. */
  action_items: { id?: string; description: string }[];
}

async function getJson<T>(path: string): Promise<T | null> {
  const res = await fetch(path, { credentials: "same-origin", headers: { accept: "application/json" } });
  if (res.status === 404) return null;
  if (res.status === 401) throw new UnauthorizedError("not signed in");
  if (!res.ok) throw new Error(`request failed (${res.status})`);
  return (await res.json()) as T;
}

export function getPostmortem(incidentId: string): Promise<Postmortem | null> {
  return getJson(`/api/incidents/${encodeURIComponent(incidentId)}/postmortem`);
}

export type ChecklistState = "done" | "pending" | "blocked";
export interface ChecklistItem {
  key: string;
  label: string;
  state: ChecklistState;
  detail: string;
}
export interface PostIncidentFlow {
  incident_id: string;
  complete: boolean;
  items: ChecklistItem[];
}
export function getPostIncidentFlow(incidentId: string): Promise<PostIncidentFlow | null> {
  return getJson(`/api/incidents/${encodeURIComponent(incidentId)}/post-incident-flow`);
}
export function generatePostmortem(incidentId: string): Promise<Postmortem> {
  return fetch(`/api/incidents/${encodeURIComponent(incidentId)}/postmortem`, {
    method: "POST",
    credentials: "same-origin",
  }).then((r) => {
    if (!r.ok) throw new Error(`request failed (${r.status})`);
    return r.json() as Promise<Postmortem>;
  });
}
/** Thrown by savePostmortem when someone else saved since the edit began (#711). */
export class PostmortemChangedError extends Error {
  constructor() {
    super("Someone else saved this post-mortem since you started editing.");
  }
}
export async function savePostmortem(
  incidentId: string,
  edit: PostmortemEdit,
  /** The `updated_at` the edit started from; the server refuses the save if the draft has moved on. */
  baseUpdatedAt?: string,
): Promise<Postmortem> {
  const res = await fetch(`/api/incidents/${encodeURIComponent(incidentId)}/postmortem`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(baseUpdatedAt ? { ...edit, updated_at: baseUpdatedAt } : edit),
  });
  if (res.status === 409) {
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    if (j.error === "changed_since") throw new PostmortemChangedError();
  }
  if (!res.ok) throw new Error(`request failed (${res.status})`);
  return (await res.json()) as Postmortem;
}
export function publishPostmortem(incidentId: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/postmortem/publish`, {});
}
export function toggleActionItem(itemId: string, done: boolean): Promise<void> {
  return postJson(`/api/postmortem-action-items/${encodeURIComponent(itemId)}`, { done });
}

/** Set or clear (null) an action item's owner and due date; only the keys sent change (#275). */
export function patchActionItem(
  itemId: string,
  patch: { owner_slack_id?: string | null; due_at?: string | null },
): Promise<void> {
  return postJson(`/api/postmortem-action-items/${encodeURIComponent(itemId)}`, patch);
}

// --- Reporting ---

export interface Report {
  from: string;
  to: string;
  opened: number;
  resolved: number;
  open_now: number;
  mttr_seconds: number | null;
  mtta_seconds: number | null;
  open_action_items: number;
}

export function getReport(period: string): Promise<Report> {
  return fetch(`/api/reports?period=${encodeURIComponent(period)}`, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  }).then((r) => {
    if (r.status === 401) throw new UnauthorizedError("not signed in");
    if (!r.ok) throw new Error(`request failed (${r.status})`);
    return r.json() as Promise<Report>;
  });
}

export function reportCsvUrl(period: string): string {
  return `/api/reports?period=${encodeURIComponent(period)}&format=csv`;
}

// --- On-call ---

export function fetchOncall(): Promise<import("@/types").OncallSection> {
  return fetch("/api/oncall", {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  }).then((r) => {
    if (r.status === 401) throw new UnauthorizedError("not signed in");
    if (!r.ok) throw new Error(`request failed (${r.status})`);
    return r.json() as Promise<import("@/types").OncallSection>;
  });
}

export type AckAlertResult =
  | { result: "acked"; alertId: string }
  | { result: "ignored"; reason: "no_open_escalation" | "already_acked" | "alert_recovered" };

/** Ack an alert. An "ignored" answer is returned (not thrown) so the page can say why (#469). */
export async function ackAlert(alertId: string): Promise<AckAlertResult> {
  const res = await fetch(`/api/oncall/alerts/${encodeURIComponent(alertId)}/ack`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const j = (await res.json().catch(() => null)) as (AckAlertResult & { error?: string; message?: string }) | null;
  if (!res.ok) throw new Error(j?.message ?? j?.error ?? `request failed (${res.status})`);
  return j ?? { result: "ignored", reason: "no_open_escalation" };
}

// --- On-call roster (engineering) management ---
async function reqJson(path: string, method: string, body?: unknown): Promise<void> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = `request failed (${res.status})`;
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) detail = j.error;
    } catch {
      /* ignore */
    }
    throw new Error(detail);
  }
}
export function addResponder(id: string, phone?: string, name?: string): Promise<void> {
  return postJson("/api/oncall/responders", { id, phone: phone || null, name });
}
export function updateResponder(id: string, patch: { name?: string; phone?: string | null; active?: boolean }): Promise<void> {
  return reqJson(`/api/oncall/responders/${encodeURIComponent(id)}`, "PATCH", patch);
}
export function removeResponder(id: string): Promise<void> {
  return reqJson(`/api/oncall/responders/${encodeURIComponent(id)}`, "DELETE");
}
export function reorderResponders(ids: string[]): Promise<void> {
  return postJson("/api/oncall/responders/reorder", { ids });
}
/** Add Engineering team members who aren't on the rotation yet. Returns who was added. */
export async function syncRosterFromEngineering(): Promise<{ added: string[] }> {
  const res = await fetch("/api/oncall/responders/sync", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const body = (await res.json().catch(() => ({}))) as { added?: string[]; reason?: string; error?: string };
  if (!res.ok) throw new Error(body.reason ?? body.error ?? `request failed (${res.status})`);
  return { added: body.added ?? [] };
}

export function promoteAlert(alertId: string): Promise<void> {
  return postJson(`/api/oncall/alerts/${encodeURIComponent(alertId)}/promote`, {});
}

export function setOncallOverride(
  responder: string,
  startsAt: string,
  endsAt: string,
): Promise<void> {
  return postJson("/api/oncall/overrides", {
    responder,
    starts_at: startsAt,
    ends_at: endsAt,
  });
}

/** End an override early; it stays in history (#477). */
export function cancelOncallOverride(id: string): Promise<void> {
  return postJson(`/api/oncall/overrides/${encodeURIComponent(id)}/cancel`, {});
}

// --- Scheduled maintenance ---

export function scheduleMaintenance(input: {
  title: string;
  body?: string;
  components?: string[];
  regions?: string[];
  starts_at: string;
  ends_at: string;
}): Promise<void> {
  return postJson("/api/maintenance", input);
}

export function cancelMaintenance(id: string): Promise<void> {
  return postJson(`/api/maintenance/${encodeURIComponent(id)}/cancel`, {});
}

// --- Insights ---

export function fetchInsights(period: string): Promise<import("@/types").Insights> {
  return fetch(`/api/insights?period=${encodeURIComponent(period)}`, {
    credentials: "same-origin",
    headers: { accept: "application/json" },
  }).then((r) => {
    if (r.status === 401) throw new UnauthorizedError("not signed in");
    if (!r.ok) throw new Error(`request failed (${r.status})`);
    return r.json() as Promise<import("@/types").Insights>;
  });
}

// --- Follow-ups + history ---

function getList<T>(path: string, key: string): Promise<T[]> {
  return fetch(path, { credentials: "same-origin", headers: { accept: "application/json" } }).then((r) => {
    if (r.status === 401) throw new UnauthorizedError("not signed in");
    if (!r.ok) throw new Error(`request failed (${r.status})`);
    return r.json().then((j) => (j as Record<string, T[]>)[key] ?? []);
  });
}

export function fetchFollowUps(onlyOpen: boolean): Promise<import("@/types").FollowUp[]> {
  return getList(`/api/followups?open=${onlyOpen ? "1" : "0"}`, "followups");
}
export function fetchHistory(filters: { severity?: string; routing_path?: string } = {}): Promise<import("@/types").HistoryIncident[]> {
  const q = new URLSearchParams();
  if (filters.severity) q.set("severity", filters.severity);
  if (filters.routing_path) q.set("routing_path", filters.routing_path);
  const qs = q.toString();
  return getList(`/api/history${qs ? `?${qs}` : ""}`, "incidents");
}

export interface AuditEntry {
  id: string;
  at: string;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  detail: Record<string, unknown> | null;
  source: string;
  /** Title of the target (request, maintenance window, token…) when it still exists. */
  target_label?: string | null;
}
export function fetchAudit(limit = 100): Promise<AuditEntry[]> {
  return getList(`/api/audit?limit=${limit}`, "entries");
}

export interface DecisionFlow {
  severity: {
    severity: string;
    label: string;
    headline: string;
    includes: string[];
    excludes: string[];
  }[];
  routing: { path: string; label: string; headline: string; detail: string }[];
  escalation_triggers: string[];
  external_comms_threshold: string[];
}
export function fetchDecisionFlow(): Promise<DecisionFlow> {
  return fetch("/api/decision-flow", { credentials: "same-origin", headers: { accept: "application/json" } }).then((r) => {
    if (r.status === 401) throw new UnauthorizedError("not signed in");
    if (!r.ok) throw new Error(`request failed (${r.status})`);
    return r.json() as Promise<DecisionFlow>;
  });
}

export interface TeamsResponse {
  teams: import("@/types").Team[];
  stakeholder_optins: string[];
  drill_teams?: import("@/types").DrillTeam[];
  /** Whose turn the next drill page is (null when Drill Engineering is empty). */
  drill_next_page?: string | null;
  user_names?: Record<string, string>;
}
export function setDrillTeamMember(team: string, userId: string, phone?: string | null): Promise<void> {
  return postJson(`/api/drill-teams/${encodeURIComponent(team)}/members`, { user_id: userId, ...(phone !== undefined ? { phone } : {}) });
}
export function removeDrillTeamMember(team: string, userId: string): Promise<void> {
  return reqJson(`/api/drill-teams/${encodeURIComponent(team)}/members/${encodeURIComponent(userId)}`, "DELETE");
}
export function addTeamMember(team: string, userId: string): Promise<void> {
  return postJson(`/api/teams/${encodeURIComponent(team)}/members`, { user_id: userId });
}
export function removeTeamMember(team: string, userId: string): Promise<void> {
  return reqJson(`/api/teams/${encodeURIComponent(team)}/members/${encodeURIComponent(userId)}`, "DELETE");
}
export function fetchTeams(): Promise<TeamsResponse> {
  return fetch(`/api/teams`, { credentials: "same-origin", headers: { accept: "application/json" } }).then((r) => {
    if (r.status === 401) throw new UnauthorizedError("not signed in");
    if (!r.ok) throw new Error(`request failed (${r.status})`);
    return r.json() as Promise<TeamsResponse>;
  });
}

export interface AskCitation {
  tool: string;
  args: Record<string, unknown>;
  incident_ids: string[];
}
export type AskResponse =
  | { ok: true; answer: string; citations: AskCitation[] }
  | { ok: false; error: string; message: string };

/** Cmd+K "Ask": a question answered from the incident data (no daily cap). */
export async function askQuestion(question: string): Promise<AskResponse> {
  const res = await fetch("/api/ask", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question }),
  });
  if (res.status === 401) throw new UnauthorizedError("not signed in");
  try {
    return (await res.json()) as AskResponse;
  } catch {
    return { ok: false, error: "bad_response", message: `Ask failed (${res.status}).` };
  }
}

// --- Workspace people (for pickers) ---
export interface Person {
  id: string;
  name: string;
}
let peoplePromise: Promise<Person[]> | null = null;
/** Everyone in the Slack workspace (humans only). Fetched once per page load. */
export function fetchPeople(): Promise<Person[]> {
  if (!peoplePromise) {
    peoplePromise = fetch("/api/people", { credentials: "same-origin", headers: { accept: "application/json" } })
      .then((r) => {
        if (r.status === 401) throw new UnauthorizedError("not signed in");
        if (!r.ok) throw new Error(`request failed (${r.status})`);
        return r.json() as Promise<{ people: Person[] }>;
      })
      .then((b) => b.people)
      .catch((e) => {
        peoplePromise = null; // allow a retry
        throw e;
      });
  }
  return peoplePromise;
}

// --- Feature request board (#164) ---
export const REQUEST_STATUSES = ["open", "planned", "in_progress", "done", "declined"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export const REQUEST_STATUS_LABEL: Record<RequestStatus, string> = {
  open: "Open",
  planned: "Planned",
  in_progress: "In progress",
  done: "Done",
  declined: "Declined",
};
export interface FeatureRequest {
  id: string;
  title: string;
  details: string | null;
  status: RequestStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
  votes: number;
  voted: boolean;
}
export interface FeatureRequestList {
  requests: FeatureRequest[];
  user_names: Record<string, string>;
  can_triage: boolean;
  viewer: string;
}

const REQUEST_ERRORS: Record<string, string> = {
  title_required: "Give your request a title.",
  title_too_long: "Keep the title under 140 characters. Put the rest in Details.",
  details_too_long: "Details are limited to 4,000 characters.",
  forbidden_not_engineering: "Only the Engineering team can change a request's status.",
  forbidden_not_author: "You can only change your own request, and only while it's Open.",
  not_found: "That request was deleted.",
};
async function requestCall<T>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? { accept: "application/json" } : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) throw new UnauthorizedError("not signed in");
  const j = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error((j.error && REQUEST_ERRORS[j.error]) || j.error || `request failed (${res.status})`);
  return j;
}
export function listFeatureRequests(): Promise<FeatureRequestList> {
  return requestCall("/api/feature-requests", "GET");
}
export function submitFeatureRequest(title: string, details: string): Promise<FeatureRequest> {
  return requestCall("/api/feature-requests", "POST", { title, details });
}
export function voteFeatureRequest(id: string, voted: boolean): Promise<{ votes: number; voted: boolean }> {
  return requestCall(`/api/feature-requests/${encodeURIComponent(id)}/vote`, "POST", { voted });
}
export function updateFeatureRequest(
  id: string,
  patch: { title?: string; details?: string; status?: RequestStatus },
): Promise<FeatureRequest> {
  return requestCall(`/api/feature-requests/${encodeURIComponent(id)}`, "PATCH", patch);
}
export function deleteFeatureRequest(id: string): Promise<{ ok: true }> {
  return requestCall(`/api/feature-requests/${encodeURIComponent(id)}`, "DELETE");
}

// --- Archive (#624): drills and force-closed incidents; nothing is deleted. ---

export function archiveIncident(incidentId: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/archive`, {});
}

export function unarchiveIncident(incidentId: string): Promise<void> {
  return postJson(`/api/incidents/${encodeURIComponent(incidentId)}/unarchive`, {});
}

/** Archive several at once; each is answered on its own. */
export async function archiveIncidents(ids: string[]): Promise<{ results: { ok: boolean; incidentId: string; message?: string }[] }> {
  const res = await fetch("/api/archive", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  if (!res.ok) throw new Error(`archive failed (${res.status})`);
  return (await res.json()) as { results: { ok: boolean; incidentId: string; message?: string }[] };
}

export async function fetchArchivedIncidents(): Promise<Incident[]> {
  return (await getJson<{ incidents: Incident[] }>("/api/archived-incidents"))?.incidents ?? [];
}
