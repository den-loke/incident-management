import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAgentToken } from "../src/mcp/agentTokens";
import { __setUsergroupClient } from "../src/teams/service";
import { getIncidentDetail, getIncidentTimeline, getDraftReportData } from "../src/incidents/read";
import { recordAudit } from "../src/audit/log";

const CREATOR = "U_MCP_READ_CREATOR";
let TOKEN = "";
beforeAll(async () => {
  __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? [CREATOR] : []), setUsers: async () => {} });
  TOKEN = (await createAgentToken(env as any, "read-test-agent", CREATOR)).token;
});
afterAll(async () => {
  __setUsergroupClient(null);
  await env.DB.prepare("DELETE FROM mcp_agent_tokens WHERE created_by = ?").bind(CREATOR).run();
});

async function seedIncident(id: string) {
  // Declared at 00:00, identified 00:10, resolved 00:40 → durations derivable.
  await env.DB.prepare(
    `INSERT INTO incidents (id, name, status, severity, routing_path, created_at, resolved_at, identified_at, closed_at, last_updated_at)
     VALUES (?, ?, 'resolved', 'sev1', 'internal', ?, ?, ?, ?, ?)`,
  ).bind(
    id, "DB is down",
    "2026-09-02T00:00:00.000Z", "2026-09-02T00:40:00.000Z",
    "2026-09-02T00:10:00.000Z", "2026-09-02T00:40:00.000Z", "2026-09-02T00:40:00.000Z",
  ).run();
  await env.DB.prepare(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind("iu_1", id, "Investigating", "investigating", "2026-09-02T00:00:00.000Z").run();
  await env.DB.prepare(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind("iu_2", id, "Fixed", "resolved", "2026-09-02T00:40:00.000Z").run();
}

async function seedIncident2(id: string) {
  await env.DB.prepare(
    `INSERT INTO incidents (id, name, status, severity, routing_path, created_at, last_updated_at)
     VALUES (?, 'Slow checkout', 'investigating', 'sev2', 'internal', ?, ?)`,
  ).bind(id, "2026-09-02T01:00:00.000Z", "2026-09-02T01:00:00.000Z").run();
}

async function rpc(body: unknown) {
  return SELF.fetch("https://x/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
}

describe("per-incident read helpers + MCP tools", () => {
  beforeEach(async () => {
    for (const t of ["incident_updates", "incidents"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });
  afterEach(async () => {
    for (const t of ["postmortem_action_items", "postmortems", "incident_updates", "incidents"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  it("getIncidentDetail returns the incident, timeline, and derived durations (seconds)", async () => {
    await seedIncident("INC-100");
    const d = await getIncidentDetail(env as any, "INC-100");
    expect(d).not.toBeNull();
    expect(d!.id).toBe("INC-100");
    // The opened entry first (#594), then the posted updates.
    expect(d!.updates.map((u) => u.body)).toEqual([expect.stringMatching(/^Incident declared/), "Investigating", "Fixed"]);
    expect(d!.updates[0]).toMatchObject({ event: "opened", created_at: d!.created_at });
    // total 40m, TTI 10m, TTR 40m.
    expect(d!.durations.total_seconds).toBe(2400);
    expect(d!.durations.time_to_identify_seconds).toBe(600);
    expect(d!.durations.time_to_resolve_seconds).toBe(2400);
  });

  it("MCP get_incident_timeline starts with when it was opened, by whom and at what severity (#594)", async () => {
    await seedIncident2("INC-102"); // now sev2, opened 01:00
    await recordAudit(env as any, {
      actor: "slack:U_OPENER", action: "incident.declare", target_type: "incident", target_id: "INC-102",
      source: "slack", detail: { severity: "sev3", routing_path: "internal" },
    });
    await env.DB.prepare(
      "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES ('iu_3', 'INC-102', 'Looking', 'investigating', '2026-09-02T01:13:00.000Z')",
    ).run();
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_incident_timeline", arguments: { incident_id: "INC-102" } } });
    const text = ((await res.json()) as any).result.content[0].text as string;
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed.timeline ?? parsed.updates;
    // Declared at SEV3 (the starting severity, not today's SEV2), by the person who raised it.
    expect(list[0]).toMatchObject({ event: "opened", created_at: "2026-09-02T01:00:00.000Z" });
    expect(list[0].body).toMatch(/^Incident declared by <@U_OPENER> as SEV3 /);
    expect(list.map((u: any) => u.body).slice(1)).toEqual(["Looking"]);
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = 'INC-102'").run();
  });

  it("getIncidentDetail returns null for an unknown incident", async () => {
    expect(await getIncidentDetail(env as any, "INC-nope")).toBeNull();
  });

  it("getIncidentTimeline returns updates chronologically; null when unknown", async () => {
    await seedIncident("INC-101");
    const t = await getIncidentTimeline(env as any, "INC-101");
    expect(t!.map((u) => u.event ?? u.status)).toEqual(["opened", "investigating", "resolved"]);
    expect(await getIncidentTimeline(env as any, "INC-nope")).toBeNull();
  });

  it("getDraftReportData bundles detail + (absent) post-mortem", async () => {
    await seedIncident("INC-102");
    const data = await getDraftReportData(env as any, "INC-102");
    expect(data!.incident.id).toBe("INC-102");
    expect(data!.postmortem).toBeNull(); // none drafted in this test
  });

  it("MCP get_incident returns the detail as JSON text; unknown id → isError", async () => {
    await seedIncident("INC-103");
    const ok = (await (await rpc({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_incident", arguments: { incident_id: "INC-103" } },
    })).json()) as { result: { content: { text: string }[]; isError: boolean } };
    expect(ok.result.isError).toBe(false);
    const parsed = JSON.parse(ok.result.content[0].text) as { id: string; durations: { total_seconds: number } };
    expect(parsed.id).toBe("INC-103");
    expect(parsed.durations.total_seconds).toBe(2400);

    const bad = (await (await rpc({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "get_incident", arguments: { incident_id: "INC-nope" } },
    })).json()) as { result: { isError: boolean } };
    expect(bad.result.isError).toBe(true);
  });

  it("get_incident and get_draft_report_data return components as a list and drop bookkeeping columns (#319)", async () => {
    await seedIncident("INC-104");
    await seedIncident2("INC-105");
    await env.DB.prepare(
      "UPDATE incidents SET components = ?, reminder_count = 3, last_reminded_at = ?, keep_until = ? WHERE id = ?",
    ).bind('["cmp_office"]', "2026-09-02T00:20:00.000Z", "2026-09-09T00:00:00.000Z", "INC-104").run();

    const call = async (name: string, id: string) => {
      const res = (await (await rpc({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { incident_id: id } },
      })).json()) as { result: { content: { text: string }[]; isError: boolean } };
      expect(res.result.isError).toBe(false);
      return JSON.parse(res.result.content[0].text) as Record<string, any>;
    };

    const inc = await call("get_incident", "INC-104");
    expect(inc.components).toEqual(["cmp_office"]);
    expect(Array.isArray(inc.regions)).toBe(true);
    for (const f of ["last_catch_up_ts", "last_catch_up_at", "soak_prompted_at", "last_reminded_at", "reminder_count", "keep_until"]) {
      expect(inc).not.toHaveProperty(f);
    }

    const report = await call("get_draft_report_data", "INC-104");
    expect(report.incident.components).toEqual(["cmp_office"]);
    expect(report.incident).not.toHaveProperty("reminder_count");

    // No components set: an empty list, not the string "[]".
    expect((await call("get_incident", "INC-105")).components).toEqual([]);

    // The helper other surfaces use keeps the bookkeeping but parses the list too.
    const detail = await getIncidentDetail(env as any, "INC-104");
    expect(detail!.components).toEqual(["cmp_office"]);
    expect((detail as any).reminder_count).toBe(3);
  });

  it("the read tools trim incident_id like the write tools do (#508)", async () => {
    await seedIncident("INC-106");
    const call = async (name: string, incident_id: string) =>
      ((await (await rpc({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { incident_id } },
      })).json()) as { result: { content: { text: string }[]; isError: boolean } }).result;

    for (const name of ["get_incident", "get_incident_timeline", "get_draft_report_data"]) {
      for (const padded of [" INC-106 ", "INC-106\n", "\tINC-106"]) {
        const res = await call(name, padded);
        expect(res.isError, `${name} ${JSON.stringify(padded)}`).toBe(false);
      }
      // Whitespace only is still a missing id, not a lookup of "".
      const blank = await call(name, "   ");
      expect(blank.isError).toBe(true);
      expect(blank.content[0].text).toContain("(none)");
    }
    expect(JSON.parse((await call("get_incident", " INC-106 ")).content[0].text).id).toBe("INC-106");
  });
});
