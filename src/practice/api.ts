/// <reference types="@cloudflare/workers-types" />
// Practice API (test environment only). Lets an agent drive whole practice
// incidents against the deployed TEST worker over plain HTTP: declare, update,
// talk in the incident channel, and resolve via the real two-person handshake.
//
// Isolation is the deployment boundary, not a tenant model (the app is
// single-tenant per install): the route FAILS CLOSED unless the worker is marked
// `DEPLOYMENT_ENV=test` AND a `PRACTICE_API_TOKEN` secret is set. Production sets
// `DEPLOYMENT_ENV=production` and never gets the token.
//
// One bearer token authenticates the client. Each write names a `persona` from a
// fixed set; the persona is a simulated actor label (NOT a credential or a
// permission scope). Every write is audited as `practice:<persona>`.
//
// All operations reuse the same command paths as the web API and Slack
// (declareIncident / postIncidentUpdate / requestResolve / confirmResolve), so a
// practice run exercises the real engine rather than a parallel copy.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { isIncidentSeverity, isRoutingPath } from "../status/types";
import type { IncidentStatus } from "../status/types";
import { declareIncident, postIncidentUpdate } from "../incidents/commands";
import { getIncidentDetail } from "../incidents/read";
import { listIncidentMessages, recordIncidentMessage } from "../incidents/messages";
import { confirmResolve, getResolutionRequest, requestResolve } from "../incidents/jointResolve";
import { recordAudit } from "../audit/log";
import { isBareDrillTag, keepDrills, markDrill, purgeDrills } from "../incidents/drills";
import { visibleText } from "../incidents/visibleText";
import { reconcilePartner } from "../oncall/partnerMonitor";
import type { SlackClient } from "../clients/slack";
import { setClientOverride, slackClientFor } from "../clients/deps";
import { pathParam } from "../http/validate";

/** The fixed, documented persona set. Derived from who acts in an incident. */
export const PRACTICE_PERSONAS = [
  "incident_commander",
  "engineer",
  "support",
  "customer_success",
] as const;
export type PracticePersona = (typeof PRACTICE_PERSONAS)[number];

export function isPracticePersona(v: unknown): v is PracticePersona {
  return typeof v === "string" && (PRACTICE_PERSONAS as readonly string[]).includes(v);
}

/** Actor string recorded in the audit log and transcript for a persona. */
export function practiceActor(persona: PracticePersona): string {
  return `practice:${persona}`;
}

const MAX_NAME = 200;
const MAX_TEXT = 10_000;
// Timeline statuses a practice update may set. `resolved` is excluded on
// purpose: resolution must go through the two-person request/confirm flow.
const UPDATE_STATUSES: IncidentStatus[] = ["investigating", "identified", "monitoring"];

/** Test hook: inject a fake Slack client for practice channel messages. */
export function __setPracticeSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("practice", f);
}
function buildSlack(env: Env): SlackClient {
  return slackClientFor("practice", env);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  // Compare over the longer length so the time doesn't leak which prefix matched.
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export type PracticeGate =
  | { ok: true }
  | { ok: false; status: 401 | 404; error: "practice_api_disabled" | "unauthorized" };

/**
 * Fail-closed gate. Disabled (404) unless DEPLOYMENT_ENV is exactly "test" and a
 * PRACTICE_API_TOKEN is configured; otherwise the bearer token must match
 * (401). Error bodies never echo the token or any configuration value.
 */
export function practiceGate(env: Env, headers: Headers): PracticeGate {
  if (env.DEPLOYMENT_ENV !== "test" || !env.PRACTICE_API_TOKEN) {
    return { ok: false, status: 404, error: "practice_api_disabled" };
  }
  const match = (headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  if (!match || !timingSafeEqual(match[1], env.PRACTICE_API_TOKEN)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true };
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const v = await request.json();
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function text(v: unknown): string {
  // Zero-width characters at the ends count as nothing, like whitespace (#486).
  return typeof v === "string" ? visibleText(v) : "";
}

/** Escape Slack control characters so practice text can't inject mentions. */
function slackEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function incidentExists(env: Env, incidentId: string): Promise<boolean> {
  const row = await new D1Db(env.DB).get<{ id: string }>("SELECT id FROM incidents WHERE id = ?", [incidentId]);
  return row !== null;
}

async function incidentChannel(env: Env, incidentId: string): Promise<string | null> {
  const row = await new D1Db(env.DB).get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return row?.channel ?? null;
}

const PREFIX = "/api/practice/incidents";
const PURGE_PATH = "/api/practice/drills/purge";
const KEEP_PATH = "/api/practice/drills/keep";
const PARTNER_PATH = "/api/practice/partners/status";
const PARTNER_INDICATORS = ["none", "minor", "major", "critical"];

/**
 * Test-only, per-request drills-only switch (#552). The scheduled E2E run checks
 * the drills-only Slack surfaces (Home tab, /drill) against the shared test
 * Worker without turning DRILLS_ONLY on for everyone using it. A request sends
 * `x-practice-drills-only: 1` and the practice token in `x-practice-token`
 * (Slack-signed requests can't use the Authorization header for it). Ignored
 * unless DEPLOYMENT_ENV is "test" and the token matches, so production can't be
 * switched this way.
 */
export function withPracticeOverrides(env: Env, headers: Headers): Env {
  if (headers.get("x-practice-drills-only") !== "1") return env;
  if (env.DEPLOYMENT_ENV !== "test" || !env.PRACTICE_API_TOKEN) return env;
  if (!timingSafeEqual(headers.get("x-practice-token") ?? "", env.PRACTICE_API_TOKEN)) return env;
  return { ...env, DRILLS_ONLY: "true" };
}

/**
 * Handle a request under /api/practice/. Returns null when the path is not a
 * practice route, so the main router can carry on.
 */
export async function handlePracticeRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const isPurge = url.pathname === PURGE_PATH;
  const isKeep = url.pathname === KEEP_PATH;
  const isPartner = url.pathname === PARTNER_PATH;
  const homeMatch = url.pathname.match(/^\/api\/practice\/home\/([^/]+)$/);
  if (!isPurge && !isKeep && !isPartner && !homeMatch && url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return null;

  const gate = practiceGate(env, request.headers);
  if (!gate.ok) return json({ error: gate.error }, gate.status);

  // GET /api/practice/home/:userId — the last App Home view published for that
  // user on the test env (#552), so E2E can assert what the Home tab shows.
  if (homeMatch) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const row = await new D1Db(env.DB).get<{ blocks: string; drills_only: number; published_at: string }>(
      "SELECT blocks, drills_only, published_at FROM home_view_captures WHERE slack_user_id = ?",
      [pathParam(homeMatch[1])],
    );
    if (!row) return json({ error: "not_found" }, 404);
    return json({ blocks: JSON.parse(row.blocks), drills_only: row.drills_only === 1, published_at: row.published_at });
  }

  // POST /api/practice/drills/keep — preserve selected drills across nightly
  // purge-all. Unknown/non-drill ids are reported without changing real incidents.
  if (isKeep) {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const body = await readBody(request);
    if (!Array.isArray(body?.ids) || !body.ids.every((id) => typeof id === "string" && id.trim().length > 0)) {
      return json({ error: "ids must be an array of non-empty strings" }, 400);
    }
    const days = body.days === undefined ? 7 : body.days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 30) {
      return json({ error: "days must be an integer from 1 to 30" }, 400);
    }
    const result = await keepDrills(env, body.ids as string[], days);
    await recordAudit(env, {
      actor: "practice:cleanup",
      action: "drills.keep",
      target_type: "incident",
      target_id: "drills",
      source: "system",
      detail: { ids: [...new Set(body.ids)], ...result },
    });
    return json(result);
  }

  // POST /api/practice/drills/purge — archive channels and delete eligible drills
  // (practice-API declares and "[E2E]"/"[DRILL]" names). Purge-all skips future
  // keeps; explicit ids override retention. Real incidents are never touched.
  // Audited as practice:cleanup.
  if (isPurge) {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    // Optional {"ids": [...]} narrows the purge to those drills (the E2E runner
    // cleans up after each passing scenario). Non-drill ids are ignored.
    const body = request.headers.get("content-type")?.includes("json") ? await readBody(request) : null;
    const ids = Array.isArray(body?.ids) ? body.ids.filter((x): x is string => typeof x === "string") : undefined;
    const result = await purgeDrills(env, buildSlack(env), ids);
    await recordAudit(env, {
      actor: "practice:cleanup",
      action: "drills.purge",
      target_type: "incident",
      target_id: "drills",
      source: "system",
      detail: { ...result },
    });
    return json(result);
  }

  // POST /api/practice/partners/status — feed the partner monitor a Statuspage
  // indicator for a practice partner, through the same reconcile path the cron
  // poll uses (alert → external route → comms notice; "none" recovers it). Ids
  // must start with "e2e-" so a practice call can never touch a real partner's
  // alert. Audited as practice:partner.
  if (isPartner) {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const body = await readBody(request);
    const id = text(body?.id);
    const name = text(body?.name);
    const indicator = text(body?.indicator).toLowerCase();
    if (!/^e2e-[a-z0-9-]{1,60}$/.test(id)) return json({ error: "id must match e2e-[a-z0-9-]+" }, 400);
    if (!name || name.length > MAX_NAME) return json({ error: "name must be between 1 and 200 characters" }, 400);
    if (isBareDrillTag(name)) return json({ error: "name must say what is wrong, not only a drill tag like [E2E]" }, 400);
    if (!PARTNER_INDICATORS.includes(indicator)) {
      return json({ error: `indicator must be one of ${PARTNER_INDICATORS.join(", ")}` }, 400);
    }
    const description = text(body?.description).slice(0, MAX_NAME);
    const result = await reconcilePartner(env, { id, name }, indicator, description);
    await recordAudit(env, {
      actor: "practice:partner",
      action: "partner.status",
      target_type: "alert",
      target_id: `partner:${id}`,
      source: "system",
      detail: { indicator, result },
    });
    return json({ result });
  }

  // POST /api/practice/incidents — declare.
  if (url.pathname === PREFIX) {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const body = await readBody(request);
    if (!isPracticePersona(body?.persona)) return personaError();
    const persona = body.persona;
    const name = text(body.name);
    if (!name || name.length > MAX_NAME) return json({ error: "name must be between 1 and 200 characters" }, 400);
    // Same rule as the web, MCP and Slack doors (#347, #486).
    if (isBareDrillTag(name)) return json({ error: "name must say what is wrong, not only a drill tag like [E2E]" }, 400);
    const note = text(body.body);
    if (note.length > MAX_TEXT) return json({ error: "body must be 10000 characters or fewer" }, 400);
    const severity = isIncidentSeverity(body.severity) ? body.severity : undefined;
    const routingPath = isRoutingPath(body.routing_path) ? body.routing_path : undefined;
    const result = await declareIncident(env, name, note || undefined, severity, routingPath, { practice: true });
    // Every practice incident is a drill: kept out of analytics, purgeable.
    await markDrill(env, result.incidentId);
    await recordAudit(env, {
      actor: practiceActor(persona),
      action: "incident.declare",
      target_type: "incident",
      target_id: result.incidentId,
      source: "system",
      detail: { name, severity: severity ?? null, routing_path: routingPath ?? null },
    });
    return json(result, 201);
  }

  const m = url.pathname.slice(PREFIX.length).match(/^\/([^/]+)(\/updates|\/messages|\/resolve|\/resolve\/confirm)?$/);
  if (!m) return json({ error: "not_found" }, 404);
  const incidentId = pathParam(m[1]);
  const action = m[2] ?? "";

  // GET /api/practice/incidents/:id — inspect (no persona needed).
  if (action === "") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const incident = await getIncidentDetail(env, incidentId);
    if (!incident) return json({ error: "not_found" }, 404);
    const db = new D1Db(env.DB);
    const [messages, resolution_request] = await Promise.all([
      listIncidentMessages(db, incidentId),
      getResolutionRequest(env, incidentId),
    ]);
    return json({ incident, messages, resolution_request });
  }

  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const body = await readBody(request);
  if (!isPracticePersona(body?.persona)) return personaError();
  const persona = body.persona;
  const actor = practiceActor(persona);
  if (!(await incidentExists(env, incidentId))) return json({ error: "not_found" }, 404);

  // POST …/updates — timeline update, optionally advancing status.
  if (action === "/updates") {
    const update = text(body.body);
    if (!update || update.length > MAX_TEXT) return json({ error: "body must be between 1 and 10000 characters" }, 400);
    let status: IncidentStatus | undefined;
    if (body.status !== undefined) {
      if (body.status === "resolved") return json({ error: "use_resolve_flow" }, 400);
      if (!UPDATE_STATUSES.includes(body.status as IncidentStatus)) return json({ error: "invalid_status" }, 400);
      status = body.status as IncidentStatus;
    }
    // Timeline entries have no author column, so the persona is shown inline.
    if (!(await postIncidentUpdate(env, incidentId, `[${actor}] ${update}`, status))) {
      return json({ error: "resolved" }, 409);
    }
    await recordAudit(env, {
      actor,
      action: "incident.update.post",
      target_type: "incident",
      target_id: incidentId,
      source: "system",
      detail: { status: status ?? null },
    });
    return json({ ok: true });
  }

  // POST …/messages — say something in the incident channel as the persona.
  if (action === "/messages") {
    const message = text(body.text);
    if (!message || message.length > MAX_TEXT) return json({ error: "text must be between 1 and 10000 characters" }, 400);
    const channel = await incidentChannel(env, incidentId);
    let ts: string | undefined;
    if (channel) {
      try {
        ts = await buildSlack(env).postMessage(channel, `*[${actor}]* ${slackEscape(message)}`);
      } catch {
        return json({ error: "slack_post_failed" }, 502);
      }
    }
    await recordIncidentMessage(new D1Db(env.DB), incidentId, { kind: "human", text: message, slackUserId: actor, ts });
    await recordAudit(env, {
      actor,
      action: "incident.message.post",
      target_type: "incident",
      target_id: incidentId,
      source: "system",
    });
    return json({ ok: true, ts: ts ?? null }, 201);
  }

  // POST …/resolve — request resolution (first half of the joint sign-off).
  if (action === "/resolve") {
    const note = text(body.body);
    if (note.length > MAX_TEXT) return json({ error: "body must be 10000 characters or fewer" }, 400);
    const channel = await incidentChannel(env, incidentId);
    // The confirm card renders the note as Slack mrkdwn, so escape it here.
    const req = await requestResolve(env, incidentId, channel ?? "", actor, note ? slackEscape(note) : undefined);
    if (!req) return json({ error: "resolved" }, 409);
    await recordAudit(env, {
      actor,
      action: "incident.resolve.request",
      target_type: "incident",
      target_id: incidentId,
      source: "system",
    });
    return json(req);
  }

  // POST …/resolve/confirm — a DIFFERENT persona confirms and resolves.
  const outcome = await confirmResolve(env, incidentId, actor);
  if (!outcome.ok) {
    return json({ error: outcome.reason }, outcome.reason === "same_person" ? 409 : 404);
  }
  await recordAudit(env, {
    actor,
    action: "incident.resolve.confirm",
    target_type: "incident",
    target_id: incidentId,
    source: "system",
  });
  return json({ ok: true });
}

function personaError(): Response {
  return json({ error: "invalid_persona", personas: PRACTICE_PERSONAS }, 400);
}
