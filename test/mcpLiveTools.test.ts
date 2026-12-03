import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAgentToken } from "../src/mcp/agentTokens";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __setUsergroupClient } from "../src/teams/service";

// Unique ids for this file (shared D1, isolatedStorage:false).
const CREATOR = "U_MCPLIVE_CREATOR";
const AGENT = "mcplive-agent";
let TOKEN = "";
let slack: FakeSlackClient;
const raised: string[] = [];

type ToolResult = { isError: boolean; content: { text: string }[] };

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await SELF.fetch("https://x/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return ((await res.json()) as { result: ToolResult }).result;
}

async function raise(): Promise<string> {
  const r = await call("raise_incident", { name: "mcplive test incident", severity: "sev3" });
  expect(r.isError).toBe(false);
  const { incident_id } = JSON.parse(r.content[0].text) as { incident_id: string };
  raised.push(incident_id);
  return incident_id;
}

async function audit(id: string, action: string) {
  return env.DB.prepare("SELECT actor, source, detail FROM audit_log WHERE target_id = ? AND action = ? ORDER BY rowid DESC")
    .bind(id, action).first<{ actor: string; source: string; detail: string }>();
}

beforeAll(async () => {
  __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? [CREATOR] : []), setUsers: async () => {} });
  TOKEN = (await createAgentToken(env as any, AGENT, CREATOR)).token;
});
beforeEach(() => {
  slack = new FakeSlackClient(true);
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer(true) });
});
afterEach(() => __resetIncidentClientOverrides());
afterAll(async () => {
  __setUsergroupClient(null);
  for (const id of raised) {
    for (const t of ["incident_updates", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
  await env.DB.prepare("DELETE FROM mcp_agent_tokens WHERE created_by = ?").bind(CREATOR).run();
  await env.DB.prepare("DELETE FROM audit_log WHERE actor = ?").bind(`mcp:${AGENT}`).run();
});

describe("MCP live-response tools", () => {
  it("lists the new tools and still exposes no resolve/close tool", async () => {
    const res = await SELF.fetch("https://x/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const names = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["post_update", "set_status", "set_severity"]));
    expect(names.some((n) => /resolve|close/.test(n))).toBe(false);
  });

  it("post_update appends an attributed update, defuses broadcasts, and audits the agent", async () => {
    const id = await raise();
    const r = await call("post_update", { incident_id: id, body: "Rolled back the deploy <!channel>" });
    expect(r.isError).toBe(false);
    const row = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE '%Rolled back%'")
      .bind(id).first<{ body: string }>();
    expect(row!.body).toContain(`${AGENT} (agent)`);
    expect(row!.body).not.toContain("<!channel>");
    expect(slack.posted.some((m) => m.text.includes("Rolled back the deploy"))).toBe(true);
    const a = await audit(id, "incident.update.post");
    expect(a).toMatchObject({ actor: `mcp:${AGENT}`, source: "mcp" });
  });

  it("post_update rejects an empty body and an unknown incident", async () => {
    const id = await raise();
    expect((await call("post_update", { incident_id: id, body: "   " })).isError).toBe(true);
    expect((await call("post_update", { incident_id: "INC-mcplive-nope", body: "x" })).isError).toBe(true);
  });

  it("set_status moves the incident and audits the new status", async () => {
    const id = await raise();
    const r = await call("set_status", { incident_id: id, status: "identified", note: "Bad config push" });
    expect(r.isError).toBe(false);
    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first<{ status: string }>();
    expect(inc!.status).toBe("identified");
    const a = await audit(id, "incident.update.post");
    expect(a!.actor).toBe(`mcp:${AGENT}`);
    expect(JSON.parse(a!.detail)).toEqual({ status: "identified" });
  });

  it("set_status refuses resolved: resolve stays human-only", async () => {
    const id = await raise();
    const r = await call("set_status", { incident_id: id, status: "resolved" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("human-only");
    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first<{ status: string }>();
    expect(inc!.status).not.toBe("resolved");
  });

  it("set_severity changes severity and audits it", async () => {
    const id = await raise();
    const r = await call("set_severity", { incident_id: id, severity: "sev1" });
    expect(r.isError).toBe(false);
    const inc = await env.DB.prepare("SELECT severity FROM incidents WHERE id = ?").bind(id).first<{ severity: string }>();
    expect(inc!.severity).toBe("sev1");
    const a = await audit(id, "incident.severity.set");
    expect(a!.actor).toBe(`mcp:${AGENT}`);
    expect((await call("set_severity", { incident_id: id, severity: "sev9" })).isError).toBe(true);
  });

  it("refuses to change a resolved incident", async () => {
    const id = await raise();
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(id).run();
    expect((await call("post_update", { incident_id: id, body: "late" })).isError).toBe(true);
    expect((await call("set_status", { incident_id: id, status: "monitoring" })).isError).toBe(true);
    expect((await call("set_severity", { incident_id: id, severity: "sev2" })).isError).toBe(true);
  });
});
