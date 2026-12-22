/// <reference types="@cloudflare/workers-types" />
// Reporting, history, follow-ups, the audit log, Ask, and the severity settings.
import { isDrillsOnly } from "../../incidents/drillsOnly";
import {
  parseDefinitionEdits,
  saveSeverityDefinitions,
  severityDefinitionsView,
} from "../../status/severityDefinitions";
import { severitySchemeView } from "../../status/severityScheme";
import { addItem, auditNoun, listItems, reorderItems, updateItem, type PickListKind } from "../../settings/pickLists";
import { buildDecisionFlow } from "../../incidents/decisionFlow";
import { recordAudit, listAudit } from "../../audit/log";
import { isIncidentSeverity, isRoutingPath } from "../../status/types";
import { D1Db } from "../../status/d1";
import { buildReport, normalizePeriod, periodWindow, reportToCsv } from "../../reporting/service";
import { buildInsights } from "../../reporting/insights";
import { listFollowUps, listIncidentHistory } from "../../reporting/followups";
import { Body, pathParam } from "../validate";
import { json } from "../respond";
import { authed, open, type Route } from "../router";

export const reportingRoutes: Route[] = [
  // The workspace's severity scheme (#381): labels and which tiers can be
  // picked, for the web app to render. Not sensitive, so no session needed.
  open("GET", "/api/severity-scheme", () => json(severitySchemeView())),
  // Whether this install runs drills only (#547), so the web app can say so
  // and lock the declare form to drills. Not sensitive: no session needed.
  open("GET", "/api/app-mode", ({ env }) => json({ drills_only: isDrillsOnly(env) })),

  // --- Reporting. GET /api/reports?period=7d|30d|90d|all&format=csv ---
  authed("GET", "/api/reports", async ({ env, url }) => {
    // Only a known period reaches the report and the CSV file name header (#396).
    const period = normalizePeriod(url.searchParams.get("period"));
    const { from, to } = periodWindow(period);
    const report = await buildReport(new D1Db(env.DB), from, to);
    if (url.searchParams.get("format") === "csv") {
      return new Response(reportToCsv(report), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="incident-report-${period}.csv"`,
        },
      });
    }
    return json(report);
  }),

  // --- Cmd+K "Ask": a question answered via the MCP read tools. POST /api/ask {question} ---
  authed("POST", "/api/ask", async ({ request, env, session }) => {
    const question = (await Body.from(request)).string("question", "invalid_question") ?? "";
    const { askQuestion } = await import("../../ask/service");
    const out = await askQuestion(env, question, `web:${session.user_id}`);
    if (out.ok) return json(out);
    const status = out.error === "not_configured" ? 503 : out.error === "model_failed" ? 502 : 400;
    return json(out, status);
  }),

  // --- Audit log. GET /api/audit?target=<id>&limit=<n> ---
  authed("GET", "/api/audit", async ({ env, url }) => {
    const targetId = url.searchParams.get("target") ?? undefined;
    const limitRaw = Number(url.searchParams.get("limit"));
    // Whole numbers only: a fractional LIMIT makes D1 throw (#312). listAudit caps it at 500.
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.floor(limitRaw) : undefined;
    const entries = await listAudit(env, { targetId, limit });
    return json({ entries });
  }),

  // --- Severity definitions (#383): what each tier means for this team.
  // Any signed-in member can read and edit them; edits are audited and never
  // touch existing incidents. ---
  authed(["GET", "PUT"], "/api/severity-definitions", async ({ request, env, session }) => {
    if (request.method === "GET") return json(severityDefinitionsView());
    const parsed = parseDefinitionEdits((await Body.from(request)).raw);
    if ("error" in parsed) return json({ error: parsed.error }, 400);
    const actor = `web:${session.user_id}`;
    const changed = await saveSeverityDefinitions(env, parsed.edits, actor);
    for (const c of changed) {
      await recordAudit(env, {
        actor,
        action: "severity_definition.update",
        target_type: "severity",
        target_id: c.severity,
        detail: { short: c.short, full: c.full, before_short: c.before.short, before_full: c.before.full },
      });
    }
    return json(severityDefinitionsView());
  }),

  // --- Regions and components (#465): two editable pick lists with seeded
  // defaults. Any signed-in member can add, rename, reorder and archive or
  // restore; every change is audited. Ids never change and nothing is deleted.
  authed("GET", /^\/api\/lists\/(regions|components)$/, async ({ env, params }) =>
    json({ items: await listItems(env, params[1] as PickListKind) }),
  ),
  authed("POST", /^\/api\/lists\/(regions|components)$/, async ({ request, env, session, params }) => {
    const kind = params[1] as PickListKind;
    const b = await Body.from(request);
    const actor = `web:${session.user_id}`;
    const r = await addItem(env, kind, b.raw.label, actor);
    if ("error" in r) return json({ error: r.error }, r.status ?? 400);
    await recordAudit(env, {
      actor,
      action: `${auditNoun(kind)}.add`,
      target_type: auditNoun(kind),
      target_id: r.ok.id,
      detail: { label: r.ok.label },
    });
    return json({ item: r.ok, items: await listItems(env, kind) }, 201);
  }),
  authed("PUT", /^\/api\/lists\/(regions|components)\/order$/, async ({ request, env, session, params }) => {
    const kind = params[1] as PickListKind;
    const b = await Body.from(request);
    const actor = `web:${session.user_id}`;
    const r = await reorderItems(env, kind, b.raw.ids, actor);
    if ("error" in r) return json({ error: r.error }, r.status ?? 400);
    if (r.ok.before.join(",") !== r.ok.after.join(",")) {
      await recordAudit(env, {
        actor,
        action: `${auditNoun(kind)}.reorder`,
        target_type: auditNoun(kind),
        target_id: kind,
        detail: { before: r.ok.before, after: r.ok.after },
      });
    }
    return json({ items: await listItems(env, kind) });
  }),
  authed("PATCH", /^\/api\/lists\/(regions|components)\/([^/]+)$/, async ({ request, env, session, params }) => {
    const kind = params[1] as PickListKind;
    const id = pathParam(params[2]);
    const b = await Body.from(request);
    const archived = b.boolean("archived", "invalid_archived");
    if (!b.has("label") && archived === undefined) return json({ error: "nothing_to_change" }, 400);
    const actor = `web:${session.user_id}`;
    const r = await updateItem(env, kind, id, { label: b.has("label") ? b.raw.label : undefined, archived }, actor);
    if ("error" in r) return json({ error: r.error }, r.status ?? 400);
    const noun = auditNoun(kind);
    const base = { actor, target_type: noun, target_id: id };
    if (r.ok.renamed) {
      await recordAudit(env, { ...base, action: `${noun}.rename`, detail: { label: r.ok.item.label, before: r.ok.before.label } });
    }
    if (r.ok.archived) await recordAudit(env, { ...base, action: `${noun}.archive`, detail: { label: r.ok.item.label } });
    if (r.ok.restored) await recordAudit(env, { ...base, action: `${noun}.restore`, detail: { label: r.ok.item.label } });
    return json({ item: r.ok.item, items: await listItems(env, kind) });
  }),

  // --- Decision flow. Static, hard-coded LOKE criteria. ---
  authed("GET", "/api/decision-flow", () => json(buildDecisionFlow())),

  authed("GET", "/api/insights", async ({ env, url }) => {
    const period = url.searchParams.get("period") ?? "90d";
    const { from, to } = periodWindow(period);
    return json(await buildInsights(new D1Db(env.DB), from, to));
  }),

  // --- Follow-ups: cross-incident action items. GET /api/followups?open=0|1 ---
  authed("GET", "/api/followups", async ({ env, url }) => {
    const onlyOpen = url.searchParams.get("open") !== "0";
    return json({ followups: await listFollowUps(new D1Db(env.DB), onlyOpen) });
  }),

  // --- Incident history. GET /api/history?severity=&routing_path= ---
  authed("GET", "/api/history", async ({ env, url }) => {
    const sevParam = url.searchParams.get("severity");
    const pathParam = url.searchParams.get("routing_path");
    return json({
      incidents: await listIncidentHistory(new D1Db(env.DB), {
        severity: isIncidentSeverity(sevParam) ? sevParam : undefined,
        routing_path: isRoutingPath(pathParam) ? pathParam : undefined,
      }),
    });
  }),
];
