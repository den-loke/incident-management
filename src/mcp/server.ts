/// <reference types="@cloudflare/workers-types" />
// MCP connector (live response + analytics). See ROADMAP → "MCP connector for
// Claude". Exposes reporting tools and narrowly scoped incident actions over
// MCP-over-HTTP. Any MCP client can query incident history and follow-ups, raise
// incidents, post updates, or change non-terminal status and severity.
//
// Deliberately minimal & self-contained: a small JSON-RPC 2.0 handler for the
// core MCP methods (initialize / tools/list / tools/call) over a single POST /mcp
// endpoint — no SDK dependency (single-tenant, opinionated). Agents authenticate
// with individual, revocable tokens; no resolve or close action is exposed.

import { schemeText } from "../status/severityScheme";
import { parseSeverity, selectableSeverities, severityCode, severityScheme, tierMarker } from "../status/severityScheme";
import { definitionsForAgents } from "../status/severityDefinitions";
import { activeRegions, isRegionId, parseRegions, regionsLabel, setIncidentRegions, type RegionId } from "../incidents/regions";
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { buildReport, periodWindow } from "../reporting/service";
import { buildInsights } from "../reporting/insights";
import { listFollowUps, listIncidentHistory } from "../reporting/followups";
import { agentIncidentView, getIncidentDetail, getIncidentTimeline, getDraftReportData } from "../incidents/read";
import { ROUTING_PATHS, SEVERITY_LABEL, isRoutingPath, responseFields, responseFor, type IncidentSeverity, type RoutingPath } from "../status/types";
import { parseComponentIds, setIncidentComponents } from "../incidents/incidentComponents";
import { soakDurationLabel } from "../incidents/soakFormat";
import { agoText, declareIncident, noChannelWarning, postIncidentUpdateWithResult, slackPostWarning } from "../incidents/commands";
import { visibleText } from "../incidents/visibleText";
import { setSeverity } from "../incidents/severity";
import { isBareDrillTag } from "../incidents/drills";
import { recordAudit, type AuditEntry } from "../audit/log";
import { agentLabel, changeByLabel, defuseUpdateMarkup, type ChangeBy } from "../slack/escape";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "incident-management", version: "1.0.0" };

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Who is calling (#382). An agent authenticates with a minted bot token and is
 * credited by its agent name; a person signs in through Claude (Enterprise
 * Managed Auth) and is credited as themselves, with their Slack identity.
 */
export type McpCaller =
  | { kind: "agent"; agentName: string; tokenId: string | null }
  | { kind: "user"; slackUserId: string; sub: string };

/** The audit actor: `mcp:<agent>` for an agent, `claude:<Slack id>` for a person. */
export function callerActor(c: McpCaller): string {
  return c.kind === "agent" ? `mcp:${c.agentName}` : `claude:${c.slackUserId}`;
}

/** How Slack posts name the caller. A person is a mention, as from Slack or the web. */
export function callerLabel(c: McpCaller): string {
  return c.kind === "agent" ? agentLabel(c.agentName) : changeByLabel({ slackUserId: c.slackUserId });
}

/** Who made a severity, region or component change, for its notice and timeline. */
function callerBy(c: McpCaller): ChangeBy {
  return c.kind === "agent" ? c.agentName : { slackUserId: c.slackUserId };
}

type ToolHandler = (env: Env, args: Record<string, unknown>, caller: McpCaller) => Promise<unknown>;

/**
 * Record an MCP action in the audit log with the id of the token that made the
 * call (#328). Several active tokens may share one agent name, so the id is what
 * ties an audit row to one credential. The id is the token's row id (shown on the
 * agents page), never the secret itself.
 */
function recordMcpAudit(env: Env, caller: McpCaller, entry: Omit<AuditEntry, "actor">): Promise<void> {
  const extra = caller.kind === "agent"
    ? caller.tokenId ? { agent_token_id: caller.tokenId } : {}
    : { via: "claude" };
  return recordAudit(env, { ...entry, actor: callerActor(caller), detail: { ...(entry.detail ?? {}), ...extra } });
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: ToolHandler;
}

const PERIOD_SCHEMA = {
  type: "string",
  enum: ["7d", "30d", "90d", "all"],
  description: "Time window (default 30d).",
};

/** Statuses an agent may set. "resolved" is human-only (joint sign-off). */
const AGENT_SETTABLE_STATUSES = ["investigating", "identified", "monitoring"] as const;
type AgentSettableStatus = (typeof AGENT_SETTABLE_STATUSES)[number];

const INCIDENT_ID_SCHEMA = { type: "string", description: "Incident id, e.g. 'INC-42'." };

/**
 * The `incident_id` argument as every incident tool reads it: trimmed, so an id
 * copied out of prose with stray spaces or newlines works for reads and writes
 * alike (#508). Empty when missing or not a string.
 */
function incidentIdArg(args: Record<string, unknown>): string {
  return typeof args.incident_id === "string" ? args.incident_id.trim() : "";
}

/**
 * Resolve the target of a live-response tool: the incident must exist and still
 * be open. Agents never act on a resolved incident (resolve is human-only).
 */
async function requireOpenIncident(env: Env, args: Record<string, unknown>): Promise<string> {
  return (await openIncident(env, args)).id;
}

/** As requireOpenIncident, and also says which status the incident has now. */
async function openIncident(env: Env, args: Record<string, unknown>): Promise<{ id: string; status: string }> {
  const id = incidentIdArg(args);
  if (!id) throw new Error("incident_id is required");
  const row = await new D1Db(env.DB).get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [id]);
  if (!row) throw new Error(`unknown incident: ${id}`);
  // Fast-fail preflight for clear errors only. The binding open-only check runs
  // at the mutation, serialized with resolve in the incident's DO.
  if (row.status === "resolved") throw resolvedError(id);
  return { id, status: row.status };
}

function resolvedError(id: string): Error {
  return new Error(`${id} is resolved; agents cannot change a resolved incident`);
}

/** Optional free text from an agent, trimmed, length-capped, broadcasts defused. */
function agentText(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error(`${field} must be a string`);
  // Zero-width characters alone are no text (#483).
  const t = visibleText(v);
  if (t.length > max) throw new Error(`${field} must be ${max} characters or fewer`);
  return t ? defuseUpdateMarkup(t) : undefined;
}

const PERIODS = ["7d", "30d", "90d", "all"];

// Argument checks (#303). A value an agent sends but we cannot use is an error
// naming what is allowed, never a silent fall back to the default: an agent
// that asked for "critical" must not be told its SEV2 incident was raised as
// asked. Leaving an optional argument out (or null) keeps the default.

function period(args: Record<string, unknown>): string {
  const p = args.period;
  if (p === undefined || p === null) return "30d";
  if (typeof p !== "string" || !PERIODS.includes(p)) throw new Error(`period must be one of ${PERIODS.join(", ")}`);
  return p;
}

/**
 * Severity values agents may send (#381): the stored ranks the scheme can pick
 * (sev1..), plus the scheme's own codes (P0..) when it isn't the SEV scheme.
 */
function acceptedSeverities(): string[] {
  const stored = [...selectableSeverities()];
  return severityScheme() === "sev" ? stored : [...selectableSeverities().map(severityCode), ...stored];
}

/** The severity filter's schema, built for the scheme in force. */
const SEVERITY_FILTER_SCHEMA = {
  type: "string",
  get enum() {
    return acceptedSeverities();
  },
  get description() {
    return `Severity, worst first: ${selectableSeverities().map((s) => `${severityCode(s)} = ${SEVERITY_LABEL[s].split(" · ")[1].toLowerCase()} (${tierMarker(s)})`).join(", ")}. Engineering tiers always get a Full response.`;
  },
};

/**
 * The severity argument when choosing one (raise_incident, set_severity): the
 * scale plus the team's own definition of each tier (#383), so agents pick
 * the tier the team would.
 */
const SEVERITY_SCHEMA = {
  type: "string",
  get enum() {
    return acceptedSeverities();
  },
  get description() {
    return `Severity, worst first. Pick the tier whose definition fits. ${definitionsForAgents()} Engineering tiers always get a Full response.`;
  },
};

function severityArg(v: unknown): IncidentSeverity | undefined {
  if (v === undefined || v === null) return undefined;
  const sev = parseSeverity(v);
  if (!sev) throw new Error(`severity must be one of ${acceptedSeverities().join(", ")}`);
  return sev;
}

function routingPathArg(v: unknown): RoutingPath | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isRoutingPath(v)) throw new Error(`routing_path must be one of ${ROUTING_PATHS.join(", ")}`);
  return v;
}

function booleanArg(v: unknown, field: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new Error(`${field} must be true or false`);
  return v;
}

const MAX_LIST_LIMIT = 500;

/** A row limit: a whole number, clamped to 1..500. Omitted → the tool's default. */
function limitArg(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) throw new Error("limit must be a whole number");
  return Math.min(Math.max(v, 1), MAX_LIST_LIMIT);
}

/** Analytics tools plus narrowly scoped live-response actions (raise, update,
 * status, severity). Resolve stays human-only. */
// Getters, so tools/list always shows the live region list (#465): the team
// can add, rename and archive regions, and only active ones can be picked.
const REGIONS_SCHEMA = {
  type: "array",
  get items() {
    return { type: "string", enum: activeRegions().map((r) => r.id) };
  },
  get description() {
    return `Affected regions (${activeRegions().map((r) => `${r.id} = ${r.label}`).join(", ")}). Omit or [] for all regions.`;
  },
};

/** Validate an MCP regions argument: omitted → all; unknown ids are an error. */
function regionsArg(v: unknown): RegionId[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((r) => isRegionId(r))) {
    throw new Error(`regions must be a list of: ${activeRegions().map((r) => r.id).join(", ")}`);
  }
  return parseRegions(v);
}

/** A set_* tool replaces the whole list, so leaving it out must not read as "clear it" (#568). */
function requireList(args: Record<string, unknown>, key: "regions" | "components"): void {
  if (args[key] !== undefined && args[key] !== null) return;
  throw new Error(`${key} is required: pass a list, or [] for ${key === "regions" ? "all regions" : "none"}`);
}

export const MCP_TOOLS: ToolDef[] = [
  {
    name: "raise_incident",
    description: "Raise a new incident. The authenticated agent identity is recorded for auditability. This tool cannot resolve or close incidents.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short incident title." },
        body: { type: "string", description: "Initial incident description." },
        severity: SEVERITY_SCHEMA,
        routing_path: {
          type: "string",
          enum: ["internal", "external", "support"],
          description: "internal = Full response (Engineering Lead and Support Lead). external = Support-led, partner outage; support = Support-led, minor (Support Lead only, nobody paged). SEV1 and SEV2 always get a Full response, whatever the path.",
        },
        regions: REGIONS_SCHEMA,
      },
      required: ["name"],
    },
    handler: async (env, args, caller) => {
      const name = typeof args.name === "string" ? visibleText(args.name) : "";
      if (!name || name.length > 200) throw new Error("name must be between 1 and 200 characters");
      if (isBareDrillTag(name)) throw new Error("name must say what is wrong, not only a drill tag like [E2E]");
      if (args.body !== undefined && args.body !== null && typeof args.body !== "string") throw new Error("body must be a string");
      const rawBody = typeof args.body === "string" ? visibleText(args.body) : undefined;
      if (rawBody && rawBody.length > 10000) throw new Error("body must be 10000 characters or fewer");
      // Text from an agent is shown as plain text, like post_update (#689).
      const body = rawBody ? defuseUpdateMarkup(rawBody) : rawBody;
      const severity = severityArg(args.severity);
      const routingPath = routingPathArg(args.routing_path);
      const regions = regionsArg(args.regions);
      const result = await declareIncident(env, name, body || undefined, severity, routingPath, { regions, dedupe: true, declarerLabel: callerLabel(caller) });
      // A retry or a second agent declaring the same title moments later gets
      // the incident that already exists (#147).
      if (result.duplicate) {
        const dup = result.duplicate;
        const currentSev = dup.currentSeverity;
        const notApplied = Boolean(dup.severityNote) && currentSev !== undefined && severity !== undefined;
        // The rest of a repeat raise isn't applied either; say so, and how to add it (#690).
        const lost = dup.notSaved ?? {};
        return {
          incident_id: result.incidentId,
          already_declared: true,
          ...(currentSev ? { severity: currentSev } : {}),
          ...(notApplied ? { severity_applied: false, requested_severity: severity } : {}),
          ...(lost.description ? { description_saved: false } : {}),
          ...(lost.regions ? { regions_applied: false, regions: regionsLabel(lost.regions.current) } : {}),
          ...(lost.routingPath ? { routing_path_applied: false, routing_path: lost.routingPath.current } : {}),
          note:
            `${result.incidentId} with this title was declared ${agoText(dup.declaredAgoMs)}; no new incident was opened.` +
            (notApplied ? ` You asked for ${severity}, but it is ${currentSev}; call set_severity if that is wrong.` : "") +
            (lost.description ? " Your description was not saved; call post_update to add it if it says something new." : "") +
            (lost.regions ? ` Your regions were not applied; it is set to ${regionsLabel(lost.regions.current)}. Call set_regions if that is wrong.` : "") +
            (lost.routingPath ? ` Your routing_path was not applied; it was declared as ${lost.routingPath.current}.` : ""),
          ...noChannelWarning(result),
        };
      }
      await recordMcpAudit(env, caller, {
        action: "incident.declare", target_type: "incident",
        target_id: result.incidentId, source: "mcp", detail: { name, severity: severity ?? null, routing_path: routingPath ?? null, regions },
      });
      // Say what the incident was actually opened with, so an agent can see
      // the defaults that applied to anything it left out.
      const opened = await new D1Db(env.DB).get<{ severity: string | null; routing_path: string | null }>(
        "SELECT severity, routing_path FROM incidents WHERE id = ?", [result.incidentId],
      );
      const openedSeverity = (opened?.severity ?? severity ?? "sev2") as IncidentSeverity;
      const openedPath = (opened?.routing_path ?? routingPath ?? "internal") as RoutingPath;
      return {
        incident_id: result.incidentId,
        severity: openedSeverity,
        severity_label: SEVERITY_LABEL[openedSeverity],
        routing_path: openedPath,
        // The response in force, as the channel shows it (#376).
        ...responseFields(openedPath, openedSeverity),
        regions: regionsLabel(regions),
        // Open, but with no Slack channel (#685).
        ...noChannelWarning(result),
      };
    },
  },
  {
    name: "post_update",
    description:
      "Post an update to an open incident's timeline and Slack channel, attributed to this agent. Does not change status. Cannot resolve. If it was saved but couldn't be posted to Slack, the result has a warning and message (and posted is false): tell people the channel hasn't seen it, and don't post it again.",
    inputSchema: {
      type: "object",
      properties: {
        incident_id: INCIDENT_ID_SCHEMA,
        body: { type: "string", description: "The update text (max 4000 characters)." },
      },
      required: ["incident_id", "body"],
    },
    handler: async (env, args, caller) => {
      const id = await requireOpenIncident(env, args);
      const body = agentText(args.body, "body", 4000);
      if (!body) throw new Error("body is required");
      const result = await postIncidentUpdateWithResult(env, id, `${callerLabel(caller)}: ${body}`);
      if (!result.ok) throw resolvedError(id);
      await recordMcpAudit(env, caller, {
        action: "incident.update.post", target_type: "incident",
        target_id: id, source: "mcp", detail: { status: null },
      });
      // Saved but not in Slack is not an error: a retry would post it twice (#581).
      const warning = slackPostWarning(result);
      return { incident_id: id, posted: !warning, ...warning };
    },
  },
  {
    name: "add_timeline_fact",
    description:
      "Record a FACT on an incident's timeline: something that happened at a specific time, typically found in " +
      "monitoring or logs (e.g. \"error rate on checkout-api rose above 5%\" at 03:02). The fact is placed at the " +
      "time it happened, which may be before the incident was declared. This is NOT a status update: it changes no " +
      "status, posts nothing in the Slack channel and isn't shown to stakeholders as the latest update. To tell " +
      "responders something now, use post_update instead. Works on open and resolved incidents.",
    inputSchema: {
      type: "object",
      properties: {
        incident_id: INCIDENT_ID_SCHEMA,
        occurred_at: {
          type: "string",
          description:
            "When it happened, as ISO 8601 with a time zone offset or Z, e.g. \"2026-12-23T03:02:00+11:00\" or " +
            "\"2026-12-22T16:02:00Z\". Use the timestamp from the source (graph, log line, alert), not the time you found it. " +
            "At most 30 days before the incident was declared, and not in the future.",
        },
        fact: { type: "string", description: "What happened, in one short sentence (max 500 characters)." },
      },
      required: ["incident_id", "occurred_at", "fact"],
    },
    handler: async (env, args, caller) => {
      const id = incidentIdArg(args);
      if (!id) throw new Error("incident_id is required");
      const when = typeof args.occurred_at === "string" ? args.occurred_at.trim() : "";
      // An explicit zone only: a bare local time is ambiguous.
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(when)) {
        throw new Error("occurred_at must be ISO 8601 with a time zone, e.g. 2026-12-23T03:02:00+11:00");
      }
      const { addIncidentFact } = await import("../incidents/facts");
      const r = await addIncidentFact(env, id, { occurredAt: when, body: args.fact, actor: callerActor(caller) });
      if (!r.ok) throw new Error(r.message);
      await recordMcpAudit(env, caller, {
        action: "incident.fact.add", target_type: "incident", target_id: id, source: "mcp",
        detail: { fact_id: r.fact.id, occurred_at: r.fact.occurred_at },
      });
      return { incident_id: id, fact_id: r.fact.id, occurred_at: r.fact.occurred_at, added: true };
    },
  },
  {
    name: "set_started_at",
    description:
      "Set when the PROBLEM really began, which can be before the incident was raised (e.g. errors started at 03:00, " +
      "the incident was raised at 06:00), or clear it with null. The raised time never changes. Used for time to " +
      "detect (started → raised). For something else that happened at a time, use add_timeline_fact instead.",
    inputSchema: {
      type: "object",
      properties: {
        incident_id: INCIDENT_ID_SCHEMA,
        started_at: {
          type: ["string", "null"],
          description:
            "ISO 8601 with a time zone offset or Z, e.g. \"2026-12-23T03:00:00+11:00\", at or before when the incident " +
            "was raised and at most 30 days before it; or null to clear.",
        },
      },
      required: ["incident_id", "started_at"],
    },
    handler: async (env, args, caller) => {
      const id = incidentIdArg(args);
      if (!id) throw new Error("incident_id is required");
      let value: string | null = null;
      if (args.started_at !== null) {
        const when = typeof args.started_at === "string" ? args.started_at.trim() : "";
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(when)) {
          throw new Error("started_at must be ISO 8601 with a time zone (e.g. 2026-12-23T03:00:00+11:00), or null to clear");
        }
        value = when;
      }
      const { setIncidentStartedAt } = await import("../incidents/startedAt");
      const r = await setIncidentStartedAt(env, id, value, callerActor(caller));
      if (!r.ok) throw new Error(r.message);
      if (r.changed) await recordMcpAudit(env, caller, {
        action: "incident.started_at.set", target_type: "incident", target_id: id, source: "mcp",
        detail: { started_at: r.startedAt, previous: r.previous },
      });
      return { incident_id: id, started_at: r.startedAt, ...(r.changed ? {} : { unchanged: true }) };
    },
  },
  {
    name: "set_status",
    description:
      "Move an open incident to investigating, identified or monitoring, with an optional note. Setting the status it already has, without a note, changes nothing and posts nothing (the result says unchanged). Resolving is human-only (joint sign-off) and is not available here. If the change was saved but couldn't be posted to Slack, the result has a warning and message: tell people the channel hasn't seen it, and don't post it again.",
    inputSchema: {
      type: "object",
      properties: {
        incident_id: INCIDENT_ID_SCHEMA,
        status: { type: "string", enum: [...AGENT_SETTABLE_STATUSES] },
        note: { type: "string", description: "Optional note explaining the change (max 4000 characters). For monitoring it may start with a check-back time, e.g. \"until 24h: fix deployed\" (5 minutes to 7 days): update reminders pause until then, and a time that can't be read is refused." },
      },
      required: ["incident_id", "status"],
    },
    handler: async (env, args, caller) => {
      const status = args.status;
      if (!(AGENT_SETTABLE_STATUSES as readonly unknown[]).includes(status)) {
        throw new Error(`status must be one of ${AGENT_SETTABLE_STATUSES.join(", ")} (resolve is human-only)`);
      }
      const { id, status: current } = await openIncident(env, args);
      const typedNote = agentText(args.note, "note", 4000);
      // "until 24h: note" on Monitoring starts a soak, as in Slack; a time that
      // can't be read is an error and the status is left alone (#719).
      const { isUnreadableSoak, parseSoakNote, SOAK_UNREADABLE_TEXT } = await import("../incidents/soak");
      if (status === "monitoring" && typedNote && isUnreadableSoak(typedNote)) throw new Error(SOAK_UNREADABLE_TEXT);
      const soak = status === "monitoring" && typedNote ? parseSoakNote(typedNote) : undefined;
      const note = soak ? soak.rest : typedNote;
      // Re-asserting the current status with nothing to say is not an update:
      // posting it would bury the last real update and reset the update
      // reminder (#318). A note is still posted, whatever the status.
      if (!note && !soak && current === status) return { incident_id: id, status, unchanged: true };
      const label = callerLabel(caller);
      const body = note ? `${label}: ${note}` : `Status set to *${status as string}* by ${label}.`;
      const result = await postIncidentUpdateWithResult(env, id, body, status as AgentSettableStatus, { soakMs: soak?.durationMs });
      if (!result.ok) throw resolvedError(id);
      await recordMcpAudit(env, caller, {
        action: "incident.update.post", target_type: "incident",
        target_id: id, source: "mcp", detail: { status, ...(soak ? { soak_ms: soak.durationMs } : {}) },
      });
      return { incident_id: id, status, ...(soak ? { check_back_in: soakDurationLabel(soak.durationMs) } : {}), ...slackPostWarning(result) };
    },
  },
  {
    name: "set_severity",
    description:
      "Change an open incident's severity, in the team's scale (see the severity argument; the stored form sev1 = worst is always accepted). The result says which response is now in force (SEV1 and SEV2 always get a Full response) and response_changed when the change moved it.",
    inputSchema: {
      type: "object",
      properties: {
        incident_id: INCIDENT_ID_SCHEMA,
        severity: SEVERITY_SCHEMA,
      },
      required: ["incident_id", "severity"],
    },
    handler: async (env, args, caller) => {
      const severity = parseSeverity(args.severity);
      if (!severity) throw new Error(`severity must be one of ${acceptedSeverities().join(", ")}`);
      const id = await requireOpenIncident(env, args);
      const before = await new D1Db(env.DB).get<{ severity: IncidentSeverity | null; routing_path: RoutingPath | null }>(
        "SELECT severity, routing_path FROM incidents WHERE id = ?", [id],
      );
      // Same setter as web and Slack (#417): a guarded write that refuses a resolved incident.
      const outcome = await setSeverity(env, id, severity, undefined, { agent: callerBy(caller) });
      if (outcome === "resolved") throw resolvedError(id);
      if (outcome === "not_found") throw new Error(`unknown incident: ${id}`);
      // Audit only a real change, as the web routes do (#475, #485).
      if (outcome === "changed") {
        await recordMcpAudit(env, caller, {
          action: "incident.severity.set", target_type: "incident",
          target_id: id, source: "mcp", detail: { severity },
        });
      }
      // Say which response is now in force, as the channel notice does (#376).
      // Re-read the route: dropping to SEV3 with an Engineering Lead engaged
      // keeps the Full response by moving the route to internal (#366, #380).
      const after = await new D1Db(env.DB).get<{ routing_path: RoutingPath | null }>(
        "SELECT routing_path FROM incidents WHERE id = ?", [id],
      );
      const beforePath = before?.routing_path ?? "internal";
      const path = after?.routing_path ?? beforePath;
      const response = responseFields(path, severity);
      return {
        incident_id: id,
        severity,
        severity_label: SEVERITY_LABEL[severity],
        routing_path: path,
        ...response,
        response_changed: responseFor(beforePath, before?.severity) !== response.response,
      };
    },
  },
  {
    name: "set_regions",
    description:
      "Set which regions an open incident affects. An empty list means all regions.",
    inputSchema: {
      type: "object",
      properties: {
        incident_id: INCIDENT_ID_SCHEMA,
        regions: REGIONS_SCHEMA,
      },
      required: ["incident_id", "regions"],
    },
    handler: async (env, args, caller) => {
      requireList(args, "regions");
      const regions = regionsArg(args.regions);
      const id = await requireOpenIncident(env, args);
      const outcome = await setIncidentRegions(env, id, regions, undefined, { agent: callerBy(caller) });
      if (outcome === "resolved") throw resolvedError(id);
      if (outcome === "not_found") throw new Error(`unknown incident: ${id}`);
      if (outcome === "changed") {
        await recordMcpAudit(env, caller, {
          action: "incident.regions.set", target_type: "incident",
          target_id: id, source: "mcp", detail: { regions },
        });
      }
      return { incident_id: id, regions: regionsLabel(regions) };
    },
  },
  {
    name: "set_components",
    description:
      "Set which status-page components an open incident affects (by component id; an unknown id is refused with the list of valid ids). While it is open those components show as degraded on the Status page. An empty list clears them.",
    inputSchema: {
      type: "object",
      properties: {
        incident_id: INCIDENT_ID_SCHEMA,
        components: { type: "array", items: { type: "string" }, description: "Component ids, e.g. cmp_ordering. [] clears." },
      },
      required: ["incident_id", "components"],
    },
    handler: async (env, args, caller) => {
      requireList(args, "components");
      const components = await parseComponentIds(env, args.components, true);
      const id = await requireOpenIncident(env, args);
      const outcome = await setIncidentComponents(env, id, components, callerBy(caller));
      if (outcome === "resolved") throw resolvedError(id);
      if (outcome === "not_found") throw new Error(`unknown incident: ${id}`);
      if (outcome === "changed") {
        await recordMcpAudit(env, caller, {
          action: "incident.components.set", target_type: "incident",
          target_id: id, source: "mcp", detail: { components },
        });
      }
      return { incident_id: id, components };
    },
  },
  {
    name: "get_report",
    description:
      "Aggregate incident metrics over a period: opened, resolved, open-now, MTTR, MTTA proxy, open action-item backlog.",
    inputSchema: { type: "object", properties: { period: PERIOD_SCHEMA } },
    handler: async (env, args) => {
      const { from, to } = periodWindow(period(args));
      return buildReport(new D1Db(env.DB), from, to);
    },
  },
  {
    name: "get_insights",
    description:
      "Analytics breakdowns over a period: incident volume by severity, by routing path, a monthly opened/resolved trend, MTTR per bucket, and the open action-item backlog.",
    inputSchema: { type: "object", properties: { period: PERIOD_SCHEMA } },
    handler: async (env, args) => {
      const { from, to } = periodWindow(period(args));
      return buildInsights(new D1Db(env.DB), from, to);
    },
  },
  {
    name: "list_follow_ups",
    description:
      "Cross-incident follow-up action items (open/done, owner, due date, overdue flag, linked Jira key, which incident). Defaults to open-only.",
    inputSchema: {
      type: "object",
      properties: { open_only: { type: "boolean", description: "Only outstanding items (default true)." } },
    },
    handler: async (env, args) => {
      const onlyOpen = booleanArg(args.open_only, "open_only") ?? true;
      return { follow_ups: await listFollowUps(new D1Db(env.DB), onlyOpen) };
    },
  },
  {
    name: "list_incidents",
    description:
      "Browsable incident history: incidents not yet resolved first, then resolved ones, each group newest raised first, each with severity, routing path, the response in force (SEV1/SEV2 are always full), affected regions (regions_label; [] = all) and components (by name), has-postmortem, and open-action count. To find which incidents affect a component or region, read these fields; no need to open each incident. Optional severity/routing_path filters. Drills (practice incidents) are left out unless include_drills is true; then each row has is_drill and force_closed (true = ended by a force close, not a normal resolve). Real incidents that were force closed are never listed. To list archived incidents, set both include_drills and include_archived to true: only drills can be both archived and listed. Each row then has archived.",
    inputSchema: {
      type: "object",
      properties: {
        severity: SEVERITY_FILTER_SCHEMA,
        routing_path: { type: "string", enum: ["internal", "external", "support"] },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIST_LIMIT, description: "Max rows (default 100, at most 500)." },
        include_drills: {
          type: "boolean",
          description: "Also list drills (practice incidents), each marked is_drill, and force_closed if it was force closed. Default false. Use it for what is open or running right now.",
        },
        include_archived: {
          type: "boolean",
          description: "Also list archived drills, and mark every row archived true or false. Needs include_drills: true as well; on its own it adds no rows, because the only other incidents that can be archived are real ones that were force closed, and those are never listed. Default false.",
        },
      },
    },
    handler: async (env, args) => {
      const severity = severityArg(args.severity);
      const routing_path = routingPathArg(args.routing_path);
      const limit = limitArg(args.limit);
      const include_drills = booleanArg(args.include_drills, "include_drills") ?? false;
      const include_archived = booleanArg(args.include_archived, "include_archived") ?? false;
      return { incidents: await listIncidentHistory(new D1Db(env.DB), { severity, routing_path, limit, include_drills, include_archived }) };
    },
  },
  {
    name: "get_incident",
    description:
      "One incident's full detail by id (e.g. 'INC-42'): status, severity, routing path, the response in force (response: full / support_led, response_label as Slack shows it), lifecycle timestamps, affected regions and components (lists), derived durations (total / time-to-identify / time-to-resolve in seconds), Slack channel, and its update timeline. paging lists every on-call page (who was paged at each step, by Slack/sms/voice and whether each was delivered, who acknowledged and when, or open = nobody yet) and every escalation to a named person (waiting, answered, here, or failed). Acknowledging a page never makes anyone the lead.",
    inputSchema: {
      type: "object",
      properties: { incident_id: { type: "string", description: "Incident id, e.g. 'INC-42'." } },
      required: ["incident_id"],
    },
    handler: async (env, args) => {
      const id = incidentIdArg(args);
      const detail = await getIncidentDetail(env, id);
      if (!detail) throw new Error(`unknown incident: ${id || "(none)"}`);
      const { incidentPaging } = await import("../oncall/pagingStatus");
      return { ...agentIncidentView(detail), paging: await incidentPaging(env, id) };
    },
  },
  {
    name: "get_incident_timeline",
    description:
      "Just the chronological update timeline for one incident by id — each entry's body, status, and timestamp. Use when you only need the narrative, not the full record.",
    inputSchema: {
      type: "object",
      properties: { incident_id: { type: "string", description: "Incident id, e.g. 'INC-42'." } },
      required: ["incident_id"],
    },
    handler: async (env, args) => {
      const id = incidentIdArg(args);
      const timeline = await getIncidentTimeline(env, id);
      if (!timeline) throw new Error(`unknown incident: ${id || "(none)"}`);
      return { timeline };
    },
  },
  {
    name: "get_draft_report_data",
    description:
      "Everything needed to draft or write up an incident report: the incident detail + timeline + derived durations, plus the (auto-drafted or human-edited) post-mortem with its Summary/Impact/Root-cause/Contributing-factors sections and action items. Feed this to an agent asked to author a post-incident report.",
    inputSchema: {
      type: "object",
      properties: { incident_id: { type: "string", description: "Incident id, e.g. 'INC-42'." } },
      required: ["incident_id"],
    },
    handler: async (env, args) => {
      const id = incidentIdArg(args);
      const data = await getDraftReportData(env, id);
      if (!data) throw new Error(`unknown incident: ${id || "(none)"}`);
      return { ...data, incident: agentIncidentView(data.incident) };
    },
  },
];

/** An input schema with every description in the team's severity scheme. */
function schemeInputSchema<T>(schema: T): T {
  return JSON.parse(JSON.stringify(schema), (k, v) => (k === "description" && typeof v === "string" ? schemeText(v) : v)) as T;
}

const TOOL_BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]));

function rpcResult(id: JsonRpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0" as const, id: id ?? null, result };
}
function rpcError(id: JsonRpcRequest["id"], code: number, message: string) {
  return { jsonrpc: "2.0" as const, id: id ?? null, error: { code, message } };
}

/** Dispatch one JSON-RPC request against the MCP surface. Returns the response
 * object, or null for a notification (no id → no reply). */
export async function dispatchMcp(env: Env, input: unknown, who: McpCaller | string, tokenId: string | null = null): Promise<object | null> {
  const caller: McpCaller = typeof who === "string" ? { kind: "agent", agentName: who, tokenId } : who;
  // Anything that is not a request object with a method (null, a number, a
  // nested array, {}) is an Invalid Request, not a crash (#303).
  if (typeof input !== "object" || input === null || Array.isArray(input)) return rpcError(null, -32600, "invalid request");
  const req = input as JsonRpcRequest;
  if (typeof req.method !== "string") {
    const id = typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
    return rpcError(id, -32600, "invalid request: method is required");
  }
  // A request with no id is a notification: it still runs (a tools/call
  // notification still posts its update) but never gets a reply (#327, #400).
  const isNotification = req.id === undefined || req.id === null;
  const reply = await answerMcp(env, req, caller);
  return isNotification ? null : reply;
}

async function answerMcp(env: Env, req: JsonRpcRequest, caller: McpCaller): Promise<object | null> {
  switch (req.method) {
    case "initialize":
      return rpcResult(req.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "notifications/initialized":
      return null; // notification, no reply
    case "ping":
      return rpcResult(req.id, {});
    case "tools/list":
      return rpcResult(req.id, {
        // Descriptions are written in SEV terms; list them in the team's scheme (#564).
        tools: MCP_TOOLS.map((t) => ({ name: t.name, description: schemeText(t.description), inputSchema: schemeInputSchema(t.inputSchema) })),
      });
    case "tools/call": {
      const name = typeof req.params?.name === "string" ? req.params.name : "";
      const tool = TOOL_BY_NAME.get(name);
      if (!tool) return rpcError(req.id, -32602, `unknown tool: ${name}`);
      const rawArgs = req.params?.arguments ?? {};
      if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) return rpcError(req.id, -32602, "arguments must be an object");
      const args = rawArgs as Record<string, unknown>;
      try {
        const data = await tool.handler(env, args, caller);
        // MCP tool result: content array. We return the JSON as text content.
        return rpcResult(req.id, {
          content: [{ type: "text", text: JSON.stringify(data) }],
          isError: false,
        });
      } catch (e) {
        return rpcResult(req.id, {
          content: [{ type: "text", text: `error: ${(e as Error).message}` }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(req.id, -32601, `method not found: ${req.method}`);
  }
}

/** Extract a non-empty bearer credential from an Authorization header. */
export function readMcpBearer(headers: Headers): string | null {
  const match = (headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}
