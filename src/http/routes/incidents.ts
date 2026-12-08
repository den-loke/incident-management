/// <reference types="@cloudflare/workers-types" />
// Web incident routes: status payload, declare, and actions on one incident.

import { authed, type Route } from "../router";
import { json, collectUserIds, readJson, WEB_NAME_MAX, WEB_TEXT_MAX, given, tooLong, isIncidentStatus, incidentChannel, incidentExists } from "../respond";
import { isRegionId, parseRegions, setIncidentRegions } from "../../regions";
import { parseComponentIds, refreshCardQuietly, setIncidentComponents } from "../../incidentComponents";
import { setDeclaredFields } from "../../incidents/store";
import { loadIncidentView, loadStatus } from "../../ui/statusPage";
import { agoText, declareIncident, postIncidentUpdate } from "../../incidents/commands";
import { requestResolve, confirmResolve } from "../../incidents/jointResolve";
import { setSeverity } from "../../incidents/severity";
import { createJiraForIncident, linkExistingJira } from "../../incidents/externalLinks";
import { recordAudit } from "../../audit/log";
import { isIncidentSeverity, isRoutingPath } from "../../status/types";
import { resolveNames } from "../../slack/directory";

export const incidentRoutes: Route[] = [
  // --- Status JSON for the SPA, gated behind a Slack session. ---
  authed("GET", "/api/status", async ({ env, session }) => {
    const data = await loadStatus(env, session);
    const user_names = await resolveNames(env, collectUserIds(data));
    return json({ ...data, user_names });
  }),

  // --- One incident by id, for detail pages of incidents older than the
  // status payload's recent window (#154). Session-gated. ---
  authed("GET", /^\/api\/incidents\/([^/]+)$/, async ({ env, params }) => {
    const incident = await loadIncidentView(env, decodeURIComponent(params[1]));
    if (!incident) return json({ error: "not_found" }, 404);
    const user_names = await resolveNames(env, collectUserIds(incident));
    return json({ incident, user_names });
  }),

  // --- Incident management (write), gated behind a Slack session. ---
  // These reuse the SAME Incident DO command path as Slack (declareIncident /
  // postIncidentUpdate / resolveIncident), so web and Slack never diverge.
  authed("POST", "/api/incidents", async ({ request, env, session }) => {
    const body = await readJson(request);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) return json({ error: "name_required" }, 400);
    // Same limits and strictness as the MCP and practice routes (#312): a
    // bad value is refused, not dropped on the way to a default.
    if (name.length > WEB_NAME_MAX) return tooLong("name", WEB_NAME_MAX);
    if (given(body?.body) && typeof body?.body !== "string") return json({ error: "invalid_body" }, 400);
    const note = typeof body?.body === "string" ? body.body : undefined;
    if (note && note.trim().length > WEB_TEXT_MAX) return tooLong("body", WEB_TEXT_MAX);
    if (given(body?.severity) && !isIncidentSeverity(body?.severity)) return json({ error: "invalid_severity" }, 400);
    if (given(body?.routing_path) && !isRoutingPath(body?.routing_path)) return json({ error: "invalid_routing_path" }, 400);
    if (given(body?.regions) && !(Array.isArray(body?.regions) && (body.regions as unknown[]).every((r) => isRegionId(r)))) {
      return json({ error: "invalid_regions" }, 400);
    }
    const severity = isIncidentSeverity(body?.severity) ? body.severity : undefined;
    const routingPath = isRoutingPath(body?.routing_path) ? body.routing_path : undefined;
    const regions = parseRegions(body?.regions);
    let components: string[];
    try {
      components = await parseComponentIds(env, body?.components, true);
    } catch (e) {
      return json({ error: "invalid_components", message: (e as Error).message }, 400);
    }
    // {drill: true} starts a drill (#317); {page: true} with it also pages the drill on-call.
    if (given(body?.drill) && typeof body?.drill !== "boolean") return json({ error: "invalid_drill" }, 400);
    if (given(body?.page) && typeof body?.page !== "boolean") return json({ error: "invalid_page" }, 400);
    const drill = body?.drill === true;
    if (body?.page === true && !drill) return json({ error: "page_needs_drill", message: "Only a drill can page the drill on-call." }, 400);
    const result = await declareIncident(env, name, note, severity, routingPath, {
      declaredBy: session.user_id,
      regions,
      dedupe: true,
      drill,
    });
    // Same title declared moments ago and still open: say so instead of
    // opening a second incident (#147). The form stays open, so a different
    // title declares a separate one.
    if (result.duplicate) {
      const msg = `${result.incidentId} with this title was declared ${agoText(result.duplicate.declaredAgoMs)}, so no second incident was opened. Use a different title to declare a separate one.`;
      return json({ error: "duplicate", message: msg, incidentId: result.incidentId }, 409);
    }
    if (components.length > 0) {
      await setDeclaredFields(env, result.incidentId, { components });
      await refreshCardQuietly(env, result.incidentId);
    }
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.declare",
      target_type: "incident",
      target_id: result.incidentId,
      detail: { name, severity: severity ?? null, routing_path: routingPath ?? null, regions, components, ...(drill ? { drill: true } : {}) },
    });
    if (drill && body?.page === true) {
      const { pageDrillOnCall } = await import("../../incidents/drillPage");
      const page = await pageDrillOnCall(env, result.incidentId, `web:${session.user_id}`);
      return json({ ...result, drill_page: page.result }, 201);
    }
    return json(result, 201);
  }),

  // POST /api/incidents/:id/drill/page — page the drill on-call for a drill (#317).
  authed("POST", /^\/api\/incidents\/([^/]+)\/drill\/page$/, async ({ env, params, session }) => {
    const { pageDrillOnCall, drillPageText } = await import("../../incidents/drillPage");
    const outcome = await pageDrillOnCall(env, decodeURIComponent(params[1]), `web:${session.user_id}`);
    if (outcome.result === "paged") return json({ ok: true, alert_id: outcome.alertId, target: outcome.target }, 201);
    if (outcome.result === "not_found") return json({ error: "not_found" }, 404);
    return json({ error: outcome.result, message: drillPageText(outcome).replace(/^:test_tube: /, "") }, 409);
  }),

  // PUT /api/incidents/:id/regions {regions: ["au", …]} — [] = all regions.
  authed("PUT", /^\/api\/incidents\/([^/]+)\/regions$/, async ({ request, env, params, session }) => {
    const body = await readJson(request);
    if (!Array.isArray(body?.regions) || !(body.regions as unknown[]).every((r) => isRegionId(r))) {
      return json({ error: "invalid_regions" }, 400);
    }
    const id = decodeURIComponent(params[1]);
    const regions = parseRegions(body.regions);
    // Open incidents only, like severity, route and components (#312).
    const outcome = await setIncidentRegions(env, id, regions, session.user_id);
    if (outcome === "not_found") return json({ error: "not_found" }, 404);
    if (outcome === "resolved") return json({ error: "resolved" }, 409);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.regions.set",
      target_type: "incident",
      target_id: id,
      detail: { regions },
    });
    return json({ ok: true, regions });
  }),

  // PUT /api/incidents/:id/components {components: ["cmp_…"]} — [] = none marked (#231). Open incidents only.
  authed("PUT", /^\/api\/incidents\/([^/]+)\/components$/, async ({ request, env, params, session }) => {
    const body = await readJson(request);
    let components: string[];
    try {
      components = await parseComponentIds(env, body?.components, true);
    } catch (e) {
      return json({ error: "invalid_components", message: (e as Error).message }, 400);
    }
    const id = decodeURIComponent(params[1]);
    const outcome = await setIncidentComponents(env, id, components);
    if (outcome === "not_found") return json({ error: "not_found" }, 404);
    if (outcome === "resolved") return json({ error: "resolved" }, 409);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.components.set",
      target_type: "incident",
      target_id: id,
      detail: { components },
    });
    return json({ ok: true, components });
  }),

  // POST /api/incidents/:id/roles {role} — the signed-in person claims (or takes over) a role,
  // same as the Slack claim buttons.
  authed("POST", /^\/api\/incidents\/([^/]+)\/roles$/, async ({ request, env, params, session }) => {
    const body = await readJson(request);
    const role = body?.role;
    if (role !== "engineering_lead" && role !== "customer_support_lead") return json({ error: "invalid_role" }, 400);
    const id = decodeURIComponent(params[1]);
    const chan = await env.DB.prepare("SELECT channel FROM incident_channels WHERE incident_id = ?").bind(id).first<{ channel: string }>();
    const exists = await env.DB.prepare("SELECT 1 AS x FROM incidents WHERE id = ?").bind(id).first();
    if (!exists) return json({ error: "not_found" }, 404);
    const { claimRole } = await import("../../roles/service");
    const outcome = await claimRole(env, id, chan?.channel ?? "", role, session.user_id);
    if (outcome.kind === "resolved") return json({ error: "resolved" }, 409);
    if (outcome.kind === "not_applicable") return json({ error: "not_applicable" }, 400);
    if (outcome.kind !== "unchanged") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.role.claim",
        target_type: "incident",
        target_id: id,
        detail: { role, outcome: outcome.kind },
      });
    }
    return json({ ok: true, outcome: outcome.kind });
  }),

  // PUT /api/incidents/:id/routing {routing_path} — switch route (#202).
  authed("PUT", /^\/api\/incidents\/([^/]+)\/routing$/, async ({ request, env, params, session }) => {
    const body = await readJson(request);
    if (!isRoutingPath(body?.routing_path)) return json({ error: "invalid_routing_path" }, 400);
    const id = decodeURIComponent(params[1]);
    const { setRoutingPath } = await import("../../incidents/routing");
    const outcome = await setRoutingPath(env, id, body.routing_path, `web:${session.user_id}`);
    if (outcome === "not_found") return json({ error: "not_found" }, 404);
    if (outcome === "resolved") return json({ error: "resolved" }, 409);
    if (outcome === "changed") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.route.set",
        target_type: "incident",
        target_id: id,
        detail: { routing_path: body.routing_path },
      });
    }
    return json({ ok: true, routing_path: body.routing_path });
  }),

  authed("PUT", /^\/api\/incidents\/([^/]+)\/severity$/, async ({ request, env, params, session }) => {
    const body = await readJson(request);
    if (!isIncidentSeverity(body?.severity)) {
      return json({ error: "invalid_severity" }, 400);
    }
    const outcome = await setSeverity(env, decodeURIComponent(params[1]), body.severity, session.user_id);
    if (outcome === "resolved") return json({ error: "resolved" }, 409);
    if (outcome === "changed") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.severity.set",
        target_type: "incident",
        target_id: decodeURIComponent(params[1]),
        detail: { severity: body.severity },
      });
    }
    return outcome === "not_found" ? json({ error: "not_found" }, 404) : json({ ok: true });
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/updates$/, async ({ request, env, params, session }) => {
    const body = await readJson(request);
    const text = typeof body?.body === "string" ? body.body.trim() : "";
    if (!text) return json({ error: "body_required" }, 400);
    if (text.length > WEB_TEXT_MAX) return tooLong("body", WEB_TEXT_MAX);
    // An unknown status is refused, not posted as a plain update (#312).
    if (given(body?.status) && !isIncidentStatus(body?.status)) return json({ error: "invalid_status" }, 400);
    const status = isIncidentStatus(body?.status) ? body.status : undefined;
    // Resolving is a two-person sign-off (invariant 5): an update can't do it.
    if (status === "resolved") {
      return json({ error: "use_resolve_request", message: "Request resolve instead; a different person confirms it." }, 400);
    }
    if (!(await incidentExists(env, decodeURIComponent(params[1])))) {
      return json({ error: "not_found" }, 404);
    }
    // Name the signed-in person, exactly as the Slack paths do (#311):
    // "<@U>: text" for a plain update, "... by <@U>: text" for a status change.
    const by = `<@${session.user_id}>`;
    const posted = status
      ? await postIncidentUpdate(env, decodeURIComponent(params[1]), text, status, { by })
      : await postIncidentUpdate(env, decodeURIComponent(params[1]), `${by}: ${text}`);
    if (!posted) {
      return json({ error: "resolved" }, 409);
    }
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.update.post",
      target_type: "incident",
      target_id: decodeURIComponent(params[1]),
      detail: { status: status ?? null },
    });
    return json({ ok: true });
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/resolve$/, async ({ request, env, params, session }) => {
    const body = await readJson(request);
    if (given(body?.body) && typeof body?.body !== "string") return json({ error: "invalid_body" }, 400);
    const note = typeof body?.body === "string" ? body.body : undefined;
    if (note && note.trim().length > WEB_TEXT_MAX) return tooLong("body", WEB_TEXT_MAX);
    const incidentId = decodeURIComponent(params[1]);
    if (!(await incidentExists(env, incidentId))) return json({ error: "not_found" }, 404);
    // Joint sign-off: this REQUESTS resolution; a different person confirms.
    const channel = await incidentChannel(env, incidentId);
    const req = await requestResolve(
      env,
      incidentId,
      channel ?? "",
      `web:${session.user_id}`,
      note,
    );
    if (!req) return json({ error: "resolved" }, 409);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.resolve.request",
      target_type: "incident",
      target_id: incidentId,
    });
    return json(req);
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/resolve\/confirm$/, async ({ env, params, session }) => {
    const outcome = await confirmResolve(
      env,
      decodeURIComponent(params[1]),
      `web:${session.user_id}`,
    );
    if (!outcome.ok) {
      const status = outcome.reason === "same_person" ? 409 : 404;
      return json({ error: outcome.reason }, status);
    }
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.resolve.confirm",
      target_type: "incident",
      target_id: decodeURIComponent(params[1]),
    });
    return json({ ok: true });
  }),

  // --- Jira: create-from-incident + link-existing (session-gated). ---
  authed("POST", /^\/api\/incidents\/([^/]+)\/jira$/, async ({ env, params, session }) => {
    const incidentId = decodeURIComponent(params[1]);
    const outcome = await createJiraForIncident(env, incidentId, `web:${session.user_id}`);
    if (outcome.result === "not_found") return json({ error: "not_found" }, 404);
    if (outcome.result === "unconfigured") return json({ error: "jira_unconfigured" }, 409);
    if (outcome.result === "drill") return json({ error: "drill", message: "Drills never create Jira issues." }, 409);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.jira.create",
      target_type: "incident",
      target_id: incidentId,
      detail: { key: outcome.link.external_key },
    });
    return json(outcome.link, 201);
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/jira\/link$/, async ({ request, env, params, session }) => {
    const incidentId = decodeURIComponent(params[1]);
    const body = await readJson(request);
    const key = typeof body?.key === "string" ? body.key : "";
    const outcome = await linkExistingJira(env, incidentId, key, `web:${session.user_id}`);
    if (outcome.result === "not_found") return json({ error: "not_found" }, 404);
    if (outcome.result === "invalid_key") return json({ error: "invalid_key" }, 400);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.jira.link",
      target_type: "incident",
      target_id: incidentId,
      detail: { key: outcome.link.external_key },
    });
    return json(outcome.link, 201);
  }),
];
