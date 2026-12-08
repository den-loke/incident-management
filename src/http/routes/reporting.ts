/// <reference types="@cloudflare/workers-types" />
// Reports, insights, follow-ups, history, audit log and web Ask.

import { authed, type Route } from "../router";
import { Body } from "../validate";
import { json } from "../respond";
import { buildDecisionFlow } from "../../incidents/decisionFlow";
import { listAudit } from "../../audit/log";
import { isIncidentSeverity, isRoutingPath } from "../../status/types";
import { D1Db } from "../../status/d1";
import { buildReport, periodWindow, reportToCsv } from "../../reporting/service";
import { buildInsights } from "../../reporting/insights";
import { listFollowUps, listIncidentHistory } from "../../reporting/followups";

export const reportingRoutes: Route[] = [
  // --- Reporting (session-gated). GET /api/reports?period=7d|30d|90d|all&format=csv ---
  authed("GET", "/api/reports", async ({ env, url }) => {
    const period = url.searchParams.get("period") ?? "30d";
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

  // --- Cmd+K "Ask" (session-gated): a question answered via the MCP read
  // tools. POST /api/ask {question} ---
  authed("POST", "/api/ask", async ({ request, env, session }) => {
    const question = (await Body.from(request)).string("question", "invalid_question") ?? "";
    const { askQuestion } = await import("../../ask/service");
    const out = await askQuestion(env, question, `web:${session.user_id}`);
    if (out.ok) return json(out);
    const status = out.error === "not_configured" ? 503 : out.error === "model_failed" ? 502 : 400;
    return json(out, status);
  }),

  // --- Audit log (session-gated). GET /api/audit?target=<id>&limit=<n> ---
  authed("GET", "/api/audit", async ({ env, url }) => {
    const targetId = url.searchParams.get("target") ?? undefined;
    const limitRaw = Number(url.searchParams.get("limit"));
    // Whole numbers only: a fractional LIMIT makes D1 throw (#312). listAudit caps it at 500.
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.floor(limitRaw) : undefined;
    const entries = await listAudit(env, { targetId, limit });
    return json({ entries });
  }),

  // --- Decision flow (session-gated). Static, hard-coded LOKE criteria. ---
  authed("GET", "/api/decision-flow", async (_c) => {
    return json(buildDecisionFlow());
  }),

  authed("GET", "/api/insights", async ({ env, url }) => {
    const period = url.searchParams.get("period") ?? "90d";
    const { from, to } = periodWindow(period);
    return json(await buildInsights(new D1Db(env.DB), from, to));
  }),

  // --- Follow-ups: cross-incident action items (session-gated). GET /api/followups?open=0|1 ---
  authed("GET", "/api/followups", async ({ env, url }) => {
    const onlyOpen = url.searchParams.get("open") !== "0";
    return json({ followups: await listFollowUps(new D1Db(env.DB), onlyOpen) });
  }),

  // --- Incident history (session-gated). GET /api/history?severity=&routing_path= ---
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
