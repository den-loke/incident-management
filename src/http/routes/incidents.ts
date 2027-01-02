/// <reference types="@cloudflare/workers-types" />
// Incidents for the web app: the status payload, one incident, and every write.
// Writes reuse the SAME Incident DO command path as Slack (declareIncident /
// postIncidentUpdate / resolve), so web and Slack never diverge.
import { isRegionId, parseRegions, readRegions, setIncidentRegions } from "../../incidents/regions";
import { mergeListChange, baseList } from "../../incidents/mergeList";
import { readComponentIds, refreshCardQuietly, setIncidentComponents } from "../../incidents/incidentComponents";
import { loadIncidentView, loadStatus } from "../../ui/statusPage";
import { soakDurationLabel } from "../../incidents/soakFormat";
import { agoText, declareIncident, noChannelWarning, postIncidentUpdateWithResult, slackPostWarning } from "../../incidents/commands";
import { visibleText } from "../../incidents/visibleText";
import { isBareDrillTag, isDrillName } from "../../incidents/drills";
import { isDrillsOnly } from "../../incidents/drillsOnly";
import { requestResolve, confirmResolve } from "../../incidents/jointResolve";
import { setSeverity } from "../../incidents/severity";
import { createJiraForIncident, linkExistingJira } from "../../incidents/externalLinks";
import { D1Db } from "../../status/d1";
import { recordAudit } from "../../audit/log";
import { isIncidentSeverity, isRoutingPath } from "../../status/types";
import { resolveNames } from "../../slack/directory";
import { Body, refuse, pathParam } from "../validate";
import { defuseUpdateMarkup } from "../../slack/escape";
import {
  collectUserIds,
  componentsOf,
  incidentChannel,
  incidentExists,
  isClaimableRole,
  isIncidentStatus,
  json,
  WEB_NAME_MAX,
  WEB_TEXT_MAX,
} from "../respond";
import { authed, type Route } from "../router";

export const incidentRoutes: Route[] = [
  // --- Status JSON for the SPA. ---
  authed("GET", "/api/status", async ({ env, session }) => {
    const data = await loadStatus(env, session);
    const user_names = await resolveNames(env, collectUserIds(data));
    return json({ ...data, user_names });
  }),

  // --- One incident by id, for detail pages of incidents older than the
  // status payload's recent window (#154). ---
  authed("GET", /^\/api\/incidents\/([^/]+)$/, async ({ env, params }) => {
    const incident = await loadIncidentView(env, pathParam(params[1]));
    if (!incident) return json({ error: "not_found" }, 404);
    const user_names = await resolveNames(env, collectUserIds(incident));
    return json({ incident, user_names });
  }),

  // GET /api/incidents/:id/paging — pages and escalations for the incident page (#637).
  authed("GET", /^\/api\/incidents\/([^/]+)\/paging$/, async ({ env, params }) => {
    const { incidentPaging } = await import("../../oncall/pagingStatus");
    const paging = await incidentPaging(env, pathParam(params[1]));
    return json({ paging, user_names: await resolveNames(env, collectUserIds(paging)) });
  }),

  authed("POST", "/api/incidents", async ({ request, env, session }) => {
    // Same limits and strictness as the MCP and practice routes (#312): a
    // bad value is refused, not dropped on the way to a default.
    const b = await Body.from(request);
    const name = visibleText(b.string("name", "name_required", { trim: true, max: WEB_NAME_MAX }));
    // A name that is only a drill tag ("[E2E]") is no name at all (#347).
    if (!name || isBareDrillTag(name)) refuse("name_required");
    const rawNote = b.string("body", "invalid_body", { max: WEB_TEXT_MAX });
    // Same as web updates: no live mentions or hidden link targets (#689).
    const note = rawNote ? defuseUpdateMarkup(visibleText(rawNote)) : rawNote;
    const severity = b.oneOf("severity", isIncidentSeverity, "invalid_severity");
    const routingPath = b.oneOf("routing_path", isRoutingPath, "invalid_routing_path");
    const regions = parseRegions(b.list("regions", isRegionId, "invalid_regions"));
    const components = await componentsOf(env, b);
    // {drill: true} starts a drill (#317); {page: true} with it also pages the drill on-call.
    const drill = b.boolean("drill", "invalid_drill") === true;
    const page = b.boolean("page", "invalid_page") === true;
    if (page && !drill) refuse("page_needs_drill", { message: "Only a drill can page the drill on-call." });
    // Drills-only mode (#547): a real declare is refused before anything is opened.
    if (isDrillsOnly(env) && !drill && !isDrillName(name)) {
      refuse("drills_only", { message: "This workspace is set up for drills only. Tick \"This is a drill\" to start one." }, 403);
    }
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
      // Slack still can't create the first one's channel (#685).
      const noChannel = noChannelWarning(result);
      if (noChannel) return json({ error: "duplicate", message: [noChannel.message, result.duplicate.severityNote, result.duplicate.notSavedNote].filter(Boolean).join(" "), incidentId: result.incidentId }, 409);
      const msg = `${result.incidentId} with this title was declared ${agoText(result.duplicate.declaredAgoMs)}, so no second incident was opened. Use a different title to declare a separate one.${result.duplicate.severityNote ? ` ${result.duplicate.severityNote}` : ""}${result.duplicate.notSavedNote ? ` ${result.duplicate.notSavedNote}` : ""}${result.duplicate.channelCreated ? " Its Slack channel, missing until now, has been created." : ""}`;
      return json({ error: "duplicate", message: msg, incidentId: result.incidentId }, 409);
    }
    if (components.length > 0) {
      const { setDeclaredField } = await import("../../incidents/store");
      await setDeclaredField(env, result.incidentId, "components", JSON.stringify(components));
      await refreshCardQuietly(env, result.incidentId);
    }
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.declare",
      target_type: "incident",
      target_id: result.incidentId,
      detail: { name, severity: severity ?? null, routing_path: routingPath ?? null, regions, components, ...(drill ? { drill: true } : {}) },
    });
    if (drill && page) {
      const { pageDrillOnCall } = await import("../../incidents/drillPage");
      const paged = await pageDrillOnCall(env, result.incidentId, `web:${session.user_id}`);
      return json({ ...result, drill_page: paged.result, ...noChannelWarning(result) }, 201);
    }
    return json({ ...result, ...noChannelWarning(result) }, 201);
  }),

  // POST /api/incidents/:id/drill/page — page the drill on-call for a drill (#317).
  authed("POST", /^\/api\/incidents\/([^/]+)\/drill\/page$/, async ({ env, session, params }) => {
    const { pageDrillOnCall, drillPageText } = await import("../../incidents/drillPage");
    const outcome = await pageDrillOnCall(env, pathParam(params[1]), `web:${session.user_id}`);
    if (outcome.result === "paged") return json({ ok: true, alert_id: outcome.alertId, target: outcome.target }, 201);
    if (outcome.result === "not_found") return json({ error: "not_found" }, 404);
    return json({ error: outcome.result, message: drillPageText(outcome).replace(/^:test_tube: /, "") }, 409);
  }),

  // PUT /api/incidents/:id/regions {regions: ["au", …]} — [] = all regions.
  authed("PUT", /^\/api\/incidents\/([^/]+)\/regions$/, async ({ request, env, session, params }) => {
    const b = await Body.from(request);
    const listed = b.list("regions", isRegionId, "invalid_regions");
    if (!listed) refuse("invalid_regions");
    const id = pathParam(params[1]);
    let regions = parseRegions(listed);
    // `base` is the list the editor started from: apply only what the person changed to the list as it is now (#792).
    const base = baseList(b.raw.base_regions);
    if (base === null) refuse("invalid_regions");
    if (base) {
      const row = await new D1Db(env.DB).get<{ regions: string | null }>("SELECT regions FROM incidents WHERE id = ?", [id]);
      // Picking nothing means "all regions" whatever the others did; otherwise apply just the person's change.
      if (row && regions.length) {
        regions = parseRegions(mergeListChange(readRegions(row.regions), parseRegions(base), regions));
      }
    }
    // Open incidents only, like severity, route and components (#312); the setter refuses a resolved one.
    const outcome = await setIncidentRegions(env, id, regions, session.user_id);
    if (outcome === "not_found") return json({ error: "not_found" }, 404);
    if (outcome === "resolved") return json({ error: "resolved" }, 409);
    // Audit only a real change, like severity and route (#475): repeating the current value is a no-op.
    if (outcome === "changed") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.regions.set",
        target_type: "incident",
        target_id: id,
        detail: { regions },
      });
    }
    return json({ ok: true, regions });
  }),

  // PUT /api/incidents/:id/components {components: ["cmp_…"]} — [] = none marked (#231). Open incidents only.
  authed("PUT", /^\/api\/incidents\/([^/]+)\/components$/, async ({ request, env, session, params }) => {
    const b = await Body.from(request);
    // Only an explicit [] clears the list; a missing or null one is a malformed request (#568).
    if (b.raw.components === undefined || b.raw.components === null) {
      refuse("invalid_components", { message: "components must be a list of component ids" });
    }
    let components = await componentsOf(env, b);
    const id = pathParam(params[1]);
    // `base_components` is the list the editor started from: apply only the person's change to the current list (#792).
    const base = baseList(b.raw.base_components);
    if (base === null) refuse("invalid_components", { message: "base_components must be a list of component ids" });
    if (base) {
      const row = await new D1Db(env.DB).get<{ components: string | null }>("SELECT components FROM incidents WHERE id = ?", [id]);
      if (row) {
        const merged = mergeListChange(readComponentIds(row.components), base, components);
        const known = new Set(merged);
        components = (await componentsOf(env, new Body({ components: merged }))).filter((c) => known.has(c));
      }
    }
    const outcome = await setIncidentComponents(env, id, components);
    if (outcome === "not_found") return json({ error: "not_found" }, 404);
    if (outcome === "resolved") return json({ error: "resolved" }, 409);
    // Audit only a real change, like severity and route (#475): repeating the current value is a no-op.
    if (outcome === "changed") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.components.set",
        target_type: "incident",
        target_id: id,
        detail: { components },
      });
    }
    return json({ ok: true, components });
  }),

  // POST /api/incidents/:id/force-close {reason, note} — one person closes an
  // accidental incident without the two-person resolve (#557). The dialog shows
  // the metrics warning; refused above the lowest severity.
  authed("POST", /^\/api\/incidents\/([^/]+)\/force-close$/, async ({ request, env, session, params }) => {
    const b = await Body.from(request);
    const reason = b.string("reason", "invalid_reason", { trim: true, max: 40 });
    const note = b.string("note", "invalid_note", { max: 2000 });
    const { forceCloseIncident } = await import("../../incidents/forceClose");
    const out = await forceCloseIncident(env, pathParam(params[1]), { actor: `web:${session.user_id}`, source: "web" }, reason, note);
    if (out.result === "not_found") return json({ error: "not_found" }, 404);
    if (out.result === "resolved") return json({ error: "resolved", message: "This incident is already resolved." }, 409);
    if (out.result === "not_lowest") return json({ error: "not_lowest_severity", message: out.message }, 409);
    if (out.result === "invalid") return json({ error: "invalid_reason", message: out.message }, 400);
    return json({ ok: true, drill: out.drill });
  }),

  // Archiving drills and force-closed incidents (#624). Nothing is deleted.
  // GET /api/archived-incidents — the archived ones, for the list's "Show archived".
  authed("GET", "/api/archived-incidents", async ({ env }) => {
    const { loadArchivedIncidents } = await import("../../ui/statusPage");
    const incidents = await loadArchivedIncidents(env);
    return json({ incidents });
  }),
  // POST /api/incidents/:id/archive and /unarchive.
  authed("POST", /^\/api\/incidents\/([^/]+)\/(archive|unarchive)$/, async ({ env, session, params }) => {
    const id = pathParam(params[1]);
    const { archiveIncident, unarchiveIncident } = await import("../../incidents/archive");
    const { slackClientFor } = await import("../../clients/deps");
    const slack = slackClientFor("archive", env);
    const r = params[2] === "archive"
      ? await archiveIncident(env, slack, id, `web:${session.user_id}`, "web")
      : await unarchiveIncident(env, slack, id, `web:${session.user_id}`, "web");
    if (!r.ok) return json({ error: r.error, message: r.message }, r.error === "not_found" ? 404 : 409);
    return json(r);
  }),
  // POST /api/archive {ids: [...]} — several at once from the list; each answered on its own.
  authed("POST", "/api/archive", async ({ request, env, session }) => {
    const b = await Body.from(request);
    const ids = b.raw.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50 || ids.some((i) => typeof i !== "string" || !i || i.length > 40)) {
      return json({ error: "invalid_ids", message: "ids must be 1 to 50 incident ids." }, 400);
    }
    const { archiveIncident } = await import("../../incidents/archive");
    const { slackClientFor } = await import("../../clients/deps");
    const slack = slackClientFor("archive", env);
    const results = [];
    for (const id of ids as string[]) results.push(await archiveIncident(env, slack, id, `web:${session.user_id}`, "web"));
    return json({ results });
  }),

  // POST /api/incidents/:id/started-at {started_at: ISO with zone | null} — when the
  // problem really began (#606); null clears it. The raised time never changes.
  authed("POST", /^\/api\/incidents\/([^/]+)\/started-at$/, async ({ request, env, session, params }) => {
    const b = await Body.from(request);
    if (!b.has("started_at")) return json({ error: "invalid_time", message: "started_at is required (ISO 8601 with a time zone, or null)." }, 400);
    const v = b.nullableString("started_at", "invalid_time", { trim: true, max: 40 });
    if (v !== null && (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(v.trim()))) {
      return json({ error: "invalid_time", message: "started_at must be ISO 8601 with a time zone, or null." }, 400);
    }
    const id = pathParam(params[1]);
    const { setIncidentStartedAt } = await import("../../incidents/startedAt");
    const r = await setIncidentStartedAt(env, id, v === null ? null : (v as string).trim(), `web:${session.user_id}`);
    if (!r.ok) return json({ error: r.error, message: r.message }, r.error === "not_found" ? 404 : 400);
    if (r.changed) await recordAudit(env, {
      actor: `web:${session.user_id}`, action: "incident.started_at.set", target_type: "incident", target_id: id, source: "web",
      detail: { started_at: r.startedAt, previous: r.previous },
    });
    return json({ ok: true, started_at: r.startedAt });
  }),

  // POST /api/incidents/:id/facts {occurred_at, fact} — record a fact on the
  // timeline at the time it happened (#600). occurred_at is ISO 8601 with a
  // zone (the page sends the browser's local time as UTC).
  authed("POST", /^\/api\/incidents\/([^/]+)\/facts$/, async ({ request, env, session, params }) => {
    const b = await Body.from(request);
    const occurredAt = b.string("occurred_at", "invalid_time", { trim: true, max: 40 }) ?? "";
    const fact = b.string("fact", "invalid_fact", { max: 2000 }) ?? "";
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(occurredAt)) {
      return json({ error: "invalid_time", message: "occurred_at must be ISO 8601 with a time zone." }, 400);
    }
    const id = pathParam(params[1]);
    const { addIncidentFact } = await import("../../incidents/facts");
    const r = await addIncidentFact(env, id, { occurredAt, body: fact, actor: `web:${session.user_id}` });
    if (!r.ok) return json({ error: r.error, message: r.message }, r.error === "not_found" ? 404 : 400);
    await recordAudit(env, {
      actor: `web:${session.user_id}`, action: "incident.fact.add", target_type: "incident", target_id: id, source: "web",
      detail: { fact_id: r.fact.id, occurred_at: r.fact.occurred_at },
    });
    return json({ ok: true, fact: r.fact });
  }),

  // POST /api/incidents/:id/roles {role} — the signed-in person claims (or takes over) a role,
  // same as the Slack claim buttons.
  authed("POST", /^\/api\/incidents\/([^/]+)\/roles$/, async ({ request, env, session, params }) => {
    const role = (await Body.from(request)).oneOf("role", isClaimableRole, "invalid_role") ?? refuse("invalid_role");
    const id = pathParam(params[1]);
    const chan = await env.DB.prepare("SELECT channel FROM incident_channels WHERE incident_id = ?").bind(id).first<{ channel: string }>();
    const exists = await env.DB.prepare("SELECT 1 AS x FROM incidents WHERE id = ?").bind(id).first();
    if (!exists) return json({ error: "not_found" }, 404);
    const { claimRole, inviteClaimer } = await import("../../roles/service");
    const outcome = await claimRole(env, id, chan?.channel ?? "", role, session.user_id);
    if (outcome.kind === "resolved") return json({ error: "resolved" }, 409);
    if (outcome.kind === "not_applicable") return json({ error: "not_applicable" }, 400);
    if (outcome.kind !== "unchanged") {
      // A web claim must not leave the new lead outside the channel they lead (#481).
      await inviteClaimer(env, chan?.channel ?? "", session.user_id);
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
  authed("PUT", /^\/api\/incidents\/([^/]+)\/routing$/, async ({ request, env, session, params }) => {
    const routingPath = (await Body.from(request)).oneOf("routing_path", isRoutingPath, "invalid_routing_path") ?? refuse("invalid_routing_path");
    const id = pathParam(params[1]);
    const { setRoutingPath } = await import("../../incidents/routing");
    const outcome = await setRoutingPath(env, id, routingPath, `web:${session.user_id}`);
    if (outcome === "not_found") return json({ error: "not_found" }, 404);
    if (outcome === "resolved") return json({ error: "resolved" }, 409);
    if (outcome === "full_required") {
      const { fullResponseRequired } = await import("../../status/severityScheme");
      return json({ error: "full_response_required", message: fullResponseRequired() }, 409);
    }
    if (outcome === "changed") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.route.set",
        target_type: "incident",
        target_id: id,
        detail: { routing_path: routingPath },
      });
    }
    return json({ ok: true, routing_path: routingPath });
  }),

  authed("PUT", /^\/api\/incidents\/([^/]+)\/severity$/, async ({ request, env, session, params }) => {
    const severity = (await Body.from(request)).oneOf("severity", isIncidentSeverity, "invalid_severity") ?? refuse("invalid_severity");
    const outcome = await setSeverity(env, pathParam(params[1]), severity, session.user_id);
    if (outcome === "resolved") return json({ error: "resolved" }, 409);
    if (outcome === "changed") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.severity.set",
        target_type: "incident",
        target_id: pathParam(params[1]),
        detail: { severity },
      });
    }
    return outcome === "not_found" ? json({ error: "not_found" }, 404) : json({ ok: true });
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/updates$/, async ({ request, env, session, params }) => {
    const b = await Body.from(request);
    // Zero-width characters alone are not an update (#483).
    const text = defuseUpdateMarkup(visibleText(b.string("body", "body_required", { trim: true, max: WEB_TEXT_MAX })));
    if (!text) refuse("body_required");
    // An unknown status is refused, not posted as a plain update (#312).
    const status = b.oneOf("status", isIncidentStatus, "invalid_status");
    // Resolving is a two-person sign-off (invariant 5): an update can't do it.
    if (status === "resolved") {
      return json({ error: "use_resolve_request", message: "Request resolve instead; a different person confirms it." }, 400);
    }
    if (!(await incidentExists(env, pathParam(params[1])))) {
      return json({ error: "not_found" }, 404);
    }
    // Name the signed-in person, exactly as the Slack paths do (#311):
    // "<@U>: text" for a plain update, "... by <@U>: text" for a status change.
    const by = `<@${session.user_id}>`;
    // "until 24h: note" on Monitoring starts a soak, as in Slack; a time that
    // can't be read is refused and the status left alone (#719).
    const { isUnreadableSoak, parseSoakNote, SOAK_UNREADABLE_TEXT } = await import("../../incidents/soak");
    if (status === "monitoring" && isUnreadableSoak(text)) {
      return json({ error: "invalid_soak", message: SOAK_UNREADABLE_TEXT }, 400);
    }
    const soak = status === "monitoring" ? parseSoakNote(text) : undefined;
    const result = status
      ? await postIncidentUpdateWithResult(env, pathParam(params[1]), (soak ? soak.rest : text) || `Status set to *${status}* by ${by}.`, status, { by, soakMs: soak?.durationMs })
      : await postIncidentUpdateWithResult(env, pathParam(params[1]), `${by}: ${text}`);
    if (!result.ok) {
      return json({ error: "resolved" }, 409);
    }
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "incident.update.post",
      target_type: "incident",
      target_id: pathParam(params[1]),
      detail: { status: status ?? null, ...(soak ? { soak_ms: soak.durationMs } : {}) },
    });
    // Saved, but maybe not in Slack (#452): say so, so nobody retries and posts it twice.
    return json({ ok: true, ...(soak ? { check_back_in: soakDurationLabel(soak.durationMs) } : {}), ...slackPostWarning(result) });
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/resolve$/, async ({ request, env, session, params }) => {
    // Mentions and disguised links in the note are shown plainly, as for updates (#665).
    const rawNote = (await Body.from(request)).string("body", "invalid_body", { max: WEB_TEXT_MAX });
    const note = rawNote === undefined ? undefined : defuseUpdateMarkup(rawNote);
    const incidentId = pathParam(params[1]);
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
    if (!req.card_posted) {
      // Saved, but with no card in Slack (#580): the web is where it can be confirmed.
      return json({
        ...req,
        warning: "slack_post_failed",
        message: "Resolve requested, but the confirm card couldn't be posted to the incident's Slack channel. Someone else can still confirm it here.",
      });
    }
    return json(req);
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/resolve\/confirm$/, async ({ env, session, params }) => {
    const outcome = await confirmResolve(
      env,
      pathParam(params[1]),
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
      target_id: pathParam(params[1]),
    });
    return json({ ok: true });
  }),

  // --- Jira: create-from-incident + link-existing. ---
  authed("POST", /^\/api\/incidents\/([^/]+)\/jira$/, async ({ env, session, params }) => {
    const incidentId = pathParam(params[1]);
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

  authed("POST", /^\/api\/incidents\/([^/]+)\/jira\/link$/, async ({ request, env, session, params }) => {
    const incidentId = pathParam(params[1]);
    const key = (await Body.from(request)).string("key", "invalid_key") ?? "";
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
