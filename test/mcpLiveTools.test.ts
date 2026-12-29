import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { D1Db } from "../src/status/d1";
import { RoleStore } from "../src/roles/store";
import { resolveIncident } from "../src/incidents/commands";
import { createAgentToken, revokeAgentToken } from "../src/mcp/agentTokens";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __setUsergroupClient } from "../src/teams/service";

// Unique ids for this file (shared D1, isolatedStorage:false).
const CREATOR = "U_MCPLIVE_CREATOR";
const AGENT = "mcplive-agent";
let TOKEN = "";
let TOKEN_ID = "";
let slack: FakeSlackClient;
const raised: string[] = [];

function engineeringMember() {
  __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? [CREATOR] : []), setUsers: async () => {} });
}

type ToolResult = { isError: boolean; content: { text: string }[] };

async function request(name: string, args: Record<string, unknown>, token: string | null = TOKEN) {
  return SELF.fetch("https://x/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await request(name, args);
  expect(res.status).toBe(200);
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

// Assert failures leave the incident, timeline, audit log AND Slack untouched.
async function snapshot(id: string) {
  return {
    incident: await env.DB.prepare("SELECT * FROM incidents WHERE id = ?").bind(id).first(),
    updates: (await env.DB.prepare("SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY rowid").bind(id).all()).results,
    audits: (await env.DB.prepare("SELECT * FROM audit_log WHERE target_id = ? ORDER BY rowid").bind(id).all()).results,
    slackMessages: slack.posted.length,
  };
}

const mutations = [
  { name: "post_update", args: { body: "Progress report" } },
  { name: "set_status", args: { status: "monitoring" } },
  { name: "set_severity", args: { severity: "sev1" } },
  { name: "set_regions", args: { regions: ["au"] } },
];

beforeAll(async () => {
  engineeringMember();
  const created = await createAgentToken(env as any, AGENT, CREATOR);
  TOKEN = created.token;
  TOKEN_ID = created.agent.id;
});
beforeEach(() => {
  engineeringMember();
  slack = new FakeSlackClient(true);
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer(true) });
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setDashboardSlackClient(undefined);
});
afterAll(async () => {
  __setUsergroupClient(null);
  for (const id of raised) {
    for (const t of ["incident_updates", "incident_channels", "incident_messages", "incident_roles"]) {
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

  it("set_status monitoring reads a check-back time like Slack; an unreadable one is refused (#719)", async () => {
    const id = await raise();
    const before = (await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first<{ status: string }>())!.status;
    const bad = await call("set_status", { incident_id: id, status: "monitoring", note: "until banana: x" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("couldn't read");
    expect(await env.DB.prepare("SELECT status, monitoring_until FROM incidents WHERE id = ?").bind(id).first()).toEqual({ status: before, monitoring_until: null });

    const ok = await call("set_status", { incident_id: id, status: "monitoring", note: "until 24h: fix deployed" });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.content[0].text)).toMatchObject({ status: "monitoring", check_back_in: "24 h" });
    const row = await env.DB.prepare("SELECT monitoring_until FROM incidents WHERE id = ?").bind(id).first<{ monitoring_until: string | null }>();
    expect(Date.parse(row!.monitoring_until!)).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const upd = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND status = 'monitoring' ORDER BY rowid DESC").bind(id).first<{ body: string }>();
    expect(upd!.body).toContain("fix deployed");
    expect(upd!.body).not.toContain("until 24h");
  });

  it("post_update preserves status, appends an attributed update, defuses broadcasts, and audits the token identity", async () => {
    const id = await raise();
    expect((await call("set_status", { incident_id: id, status: "identified" })).isError).toBe(false);
    const r = await call("post_update", {
      incident_id: id, body: "Rolled back the deploy <!channel> <!here> <!everyone>", actor: "human-spoof", agent_name: "other-agent",
      status: "resolved",
    });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content[0].text)).toEqual({ incident_id: id, posted: true });
    const row = await env.DB.prepare("SELECT body, status FROM incident_updates WHERE incident_id = ? AND body LIKE '%Rolled back%'")
      .bind(id).first<{ body: string; status: string }>();
    expect(row!.body).toContain(`${AGENT} (agent)`);
    expect(row!.body).not.toMatch(/<!(channel|here|everyone)>/);
    expect(row!.status).toBe("identified");
    expect(await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first()).toEqual({ status: "identified" });
    expect(slack.posted.some((m) => m.text === row!.body)).toBe(true);
    expect(await audit(id, "incident.update.post")).toMatchObject({ actor: `mcp:${AGENT}`, source: "mcp", detail: JSON.stringify({ status: null, agent_token_id: TOKEN_ID }) });
  });

  it.each([
    ["not_in_channel", /couldn't be posted to the incident's Slack channel\. Don't post it again/],
    ["is_archived", /archived or gone\. Don't post it again/],
  ])("post_update and set_status say so when the update is saved but Slack refuses it: %s (#581)", async (code, message) => {
    const id = await raise();
    class RefusingSlack extends FakeSlackClient {
      override async postMessage(): Promise<string> {
        throw new Error(`slack chat.postMessage failed: ${code}`);
      }
    }
    __setIncidentClientOverrides({ slack: () => new RefusingSlack(false), summarizer: () => new FakeSummarizer(true) });

    const update = await call("post_update", { incident_id: id, body: `Unseen progress, ${code}` });
    // Not an error: it was saved, and an agent that retried would post it twice.
    expect(update.isError).toBe(false);
    expect(JSON.parse(update.content[0].text)).toEqual({
      incident_id: id, posted: false, warning: "slack_post_failed", message: expect.stringMatching(message),
    });

    const status = await call("set_status", { incident_id: id, status: "identified", note: `Unseen cause, ${code}` });
    expect(status.isError).toBe(false);
    expect(JSON.parse(status.content[0].text)).toEqual({
      incident_id: id, status: "identified", warning: "slack_post_failed", message: expect.stringMatching(message),
    });

    // Both are on the timeline once, and the status change applied. (Matched by
    // code: raise() folds into the still-open incident of the same title.)
    const rows = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE ?").bind(id, `%Unseen%${code}`).all();
    expect(rows.results).toHaveLength(2);
    expect(await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first()).toEqual({ status: "identified" });
  });

  it.each(["investigating", "identified", "monitoring"])("set_status accepts %s and audits the token identity", async (status) => {
    const id = await raise();
    const r = await call("set_status", { incident_id: id, status, note: "Bad config push <!channel>", actor: "human-spoof" });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content[0].text)).toEqual({ incident_id: id, status });
    expect(await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first()).toEqual({ status });
    const row = await env.DB.prepare("SELECT body, status FROM incident_updates WHERE incident_id = ? ORDER BY rowid DESC").bind(id)
      .first<{ body: string; status: string }>();
    expect(row!.body).toContain(`${AGENT} (agent)`);
    expect(row!.body).not.toContain("<!channel>");
    expect(row!.status).toBe(status);
    // Posted as a status-change notice that carries the body (#224).
    expect(slack.posted.some((m) => m.text.includes(row!.body) && m.text.includes("Status "))).toBe(true);
    const a = await audit(id, "incident.update.post");
    expect(a).toMatchObject({ actor: `mcp:${AGENT}`, source: "mcp" });
    expect(JSON.parse(a!.detail)).toEqual({ status, agent_token_id: TOKEN_ID });
  });

  it("raise_incident takes regions and set_regions changes them, audited to the token identity", async () => {
    const r = await call("raise_incident", { name: "mcplive regions", regions: ["uk"] });
    expect(r.isError).toBe(false);
    const { incident_id: id, regions } = JSON.parse(r.content[0].text) as { incident_id: string; regions: string };
    raised.push(id);
    expect(regions).toBe("UK");
    const set = await call("set_regions", { incident_id: id, regions: ["au", "us"] });
    expect(set.isError).toBe(false);
    expect(JSON.parse(set.content[0].text)).toEqual({ incident_id: id, regions: "Australia, USA" });
    expect(await env.DB.prepare("SELECT regions FROM incidents WHERE id = ?").bind(id).first()).toEqual({ regions: '["au","us"]' });
    const a = await audit(id, "incident.regions.set");
    expect(a).toMatchObject({ actor: `mcp:${AGENT}`, source: "mcp" });
    expect(JSON.parse(a!.detail)).toEqual({ regions: ["au", "us"], agent_token_id: TOKEN_ID });
    expect((await call("set_regions", { incident_id: id, regions: ["mars"] })).isError).toBe(true);
  });

  it("raise_incident reports the severity and routing path it opened with (#303)", async () => {
    const d = await call("raise_incident", { name: "mcplive defaults stated" });
    expect(d.isError).toBe(false);
    const defaults = JSON.parse(d.content[0].text) as { incident_id: string; severity: string; routing_path: string };
    raised.push(defaults.incident_id);
    expect(defaults).toMatchObject({ severity: "sev2", routing_path: "internal" });
    const e = await call("raise_incident", { name: "mcplive explicit stated", severity: "sev1", routing_path: "external", body: "Partner down" });
    expect(e.isError).toBe(false);
    const explicit = JSON.parse(e.content[0].text) as { incident_id: string; severity: string; routing_path: string };
    raised.push(explicit.incident_id);
    expect(explicit).toMatchObject({ severity: "sev1", routing_path: "external" });
    expect(await env.DB.prepare("SELECT severity, routing_path FROM incidents WHERE id = ?").bind(explicit.incident_id).first())
      .toEqual({ severity: "sev1", routing_path: "external" });
  });

  it("tool results say which response is in force: SEV1/SEV2 are Full whatever the path (#376)", async () => {
    const r = await call("raise_incident", { name: "mcplive minor support-led", severity: "sev3", routing_path: "support" });
    expect(r.isError).toBe(false);
    const minor = JSON.parse(r.content[0].text) as { incident_id: string };
    raised.push(minor.incident_id);
    expect(minor).toMatchObject({ routing_path: "support", response: "support_led", response_label: "Support-led · Minor" });

    const up = await call("set_severity", { incident_id: minor.incident_id, severity: "sev2" });
    expect(up.isError).toBe(false);
    expect(JSON.parse(up.content[0].text)).toEqual({
      incident_id: minor.incident_id, severity: "sev2", severity_label: "SEV2 · Partial", routing_path: "support",
      response: "full", response_label: "Full response · Minor", response_changed: true,
    });
    const again = await call("set_severity", { incident_id: minor.incident_id, severity: "sev1" });
    expect(JSON.parse(again.content[0].text)).toMatchObject({ response: "full", response_changed: false });

    const got = await call("get_incident", { incident_id: minor.incident_id });
    expect(JSON.parse(got.content[0].text)).toMatchObject({
      severity: "sev1", routing_path: "support", response: "full", response_label: "Full response · Minor",
    });
    const draft = await call("get_draft_report_data", { incident_id: minor.incident_id });
    expect(JSON.parse(draft.content[0].text).incident).toMatchObject({ response: "full" });
    const listed = await call("list_incidents", { routing_path: "support", limit: 500 });
    const row = (JSON.parse(listed.content[0].text) as { incidents: { id: string; response: string }[] }).incidents
      .find((i) => i.id === minor.incident_id);
    expect(row).toMatchObject({ response: "full", response_label: "Full response · Minor" });

    const partner = await call("raise_incident", { name: "mcplive sev1 partner outage", severity: "sev1", routing_path: "external" });
    const p = JSON.parse(partner.content[0].text) as { incident_id: string };
    raised.push(p.incident_id);
    expect(p).toMatchObject({ routing_path: "external", response: "full", response_label: "Full response · Partner outage" });
  });

  it("set_severity to SEV3 reports the kept Full response when an Engineering Lead is engaged (#380)", async () => {
    for (const start of ["external", "support"] as const) {
      const r = await call("raise_incident", { name: `mcplive kept full ${start}`, severity: "sev2", routing_path: start });
      expect(r.isError).toBe(false);
      const { incident_id } = JSON.parse(r.content[0].text) as { incident_id: string };
      raised.push(incident_id);
      await new RoleStore(new D1Db(env.DB)).assign(incident_id, "engineering_lead", "U0MCPLIVE_ENG");

      const down = await call("set_severity", { incident_id, severity: "sev3" });
      expect(down.isError).toBe(false);
      expect(JSON.parse(down.content[0].text)).toEqual({
        incident_id, severity: "sev3", severity_label: "SEV3 · Minor", routing_path: "internal",
        response: "full", response_label: "Full response", response_changed: false,
      });
      const got = await call("get_incident", { incident_id });
      expect(JSON.parse(got.content[0].text)).toMatchObject({ routing_path: "internal", response: "full" });
    }
  });

  it("set_severity to SEV3 with nobody as Engineering Lead reports the drop to Support-led (#380)", async () => {
    const r = await call("raise_incident", { name: "mcplive drop to support-led", severity: "sev2", routing_path: "external" });
    const { incident_id } = JSON.parse(r.content[0].text) as { incident_id: string };
    raised.push(incident_id);
    const down = await call("set_severity", { incident_id, severity: "sev3" });
    expect(JSON.parse(down.content[0].text)).toMatchObject({
      routing_path: "external", response: "support_led", response_changed: true,
    });
  });

  it("set_status supplies an attributed note when no note is provided", async () => {
    const id = await raise();
    // raise() reuses one incident: start from another status so this is a real change (#318).
    expect((await call("set_status", { incident_id: id, status: "investigating", note: "Back to investigating" })).isError).toBe(false);
    expect((await call("set_status", { incident_id: id, status: "monitoring" })).isError).toBe(false);
    expect(slack.posted.some((m) => m.text.includes("*Monitoring*") && m.text.includes(`${AGENT} (agent)`))).toBe(true);
  });

  it("set_status with the current status and no note posts nothing and changes nothing (#318)", async () => {
    const made = await call("raise_incident", { name: "mcplive repeated status check", severity: "sev3" });
    const { incident_id: id } = JSON.parse(made.content[0].text) as { incident_id: string };
    raised.push(id);
    expect((await call("set_status", { incident_id: id, status: "identified" })).isError).toBe(false);
    const before = await snapshot(id);
    for (let i = 0; i < 2; i++) {
      const r = await call("set_status", { incident_id: id, status: "identified", note: i ? "   " : undefined });
      expect(r.isError).toBe(false);
      expect(JSON.parse(r.content[0].text)).toEqual({ incident_id: id, status: "identified", unchanged: true });
    }
    expect(await snapshot(id)).toEqual(before);
    // With a note it is a real update and is posted, even though the status is the same.
    const noted = await call("set_status", { incident_id: id, status: "identified", note: "Still identified, fix rolling out" });
    expect(JSON.parse(noted.content[0].text)).toEqual({ incident_id: id, status: "identified" });
    expect(slack.posted.some((m) => m.text.includes("Still identified, fix rolling out"))).toBe(true);
    expect((await snapshot(id)).updates.length).toBe(before.updates.length + 1);
  });

  it("severity, region and component changes by an agent name the agent in the channel and on the timeline (#304)", async () => {
    // Its own incident: raise() reuses one incident across tests (duplicate-declare guard).
    const made = await call("raise_incident", { name: "mcplive attribution check", severity: "sev3" });
    const { incident_id: id } = JSON.parse(made.content[0].text) as { incident_id: string };
    raised.push(id);
    const cmp = (await env.DB.prepare("SELECT id, name FROM components ORDER BY name LIMIT 1").first<{ id: string; name: string }>())!;
    // Change notices go out through the dashboard's Slack client.
    __setDashboardSlackClient(() => slack);
    const label = `:robot_face: _${AGENT} (agent)_`;
    const lastUpdate = async () =>
      (await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? ORDER BY rowid DESC").bind(id)
        .first<{ body: string }>())!.body;

    expect((await call("set_severity", { incident_id: id, severity: "sev1" })).isError).toBe(false);
    expect(slack.posted.some((m) => m.text.includes("Severity changed") && m.text.endsWith(` by ${label}.`))).toBe(true);
    expect(await lastUpdate()).toBe(`Severity set to SEV1 · Major by ${AGENT} (agent).`);

    expect((await call("set_regions", { incident_id: id, regions: ["au", "sg"] })).isError).toBe(false);
    expect(slack.posted.some((m) => m.text.includes("Affected regions changed") && m.text.endsWith(` by ${label}.`))).toBe(true);
    expect(await lastUpdate()).toBe(`Affected regions set to Australia, Singapore by ${AGENT} (agent).`);

    expect((await call("set_components", { incident_id: id, components: [cmp.id] })).isError).toBe(false);
    expect(slack.posted.some((m) =>
      m.text === `:jigsaw: Affected components changed from *none* to *${cmp.name}* by ${label}.`)).toBe(true);
    expect(await lastUpdate()).toBe(`Affected components set to ${cmp.name} by ${AGENT} (agent).`);

    // Setting what is already there announces nothing new.
    const posted = slack.posted.length;
    expect((await call("set_components", { incident_id: id, components: [cmp.id] })).isError).toBe(false);
    expect(slack.posted.length).toBe(posted);
  });

  it("a repeat raise_incident says what wasn't saved and which tool adds it (#690)", async () => {
    const name = `mcplive repeat ${Date.now()}`;
    const send = async (args: Record<string, unknown>) => JSON.parse((await call("raise_incident", { name, ...args })).content[0].text);
    const first = await send({ body: "Exports time out", regions: ["au"] });
    raised.push(first.incident_id);

    const retry = await send({ body: "Exports time out", regions: ["au"] });
    expect(retry.already_declared).toBe(true);
    expect(retry).not.toHaveProperty("description_saved");
    expect(retry).not.toHaveProperty("regions_applied");

    const second = await send({ body: "Imports fail too", regions: ["us"], routing_path: "support" });
    expect(second).toMatchObject({
      incident_id: first.incident_id, already_declared: true,
      description_saved: false, regions_applied: false, routing_path_applied: false, routing_path: "internal",
    });
    expect(second.note).toContain("call post_update");
    expect(second.note).toContain("set_regions");
  });

  it.each(["sev1", "sev2", "sev3"])("set_severity accepts %s and audits the token identity", async (severity) => {
    const id = await raise();
    const before = await env.DB.prepare("SELECT severity FROM incidents WHERE id = ?").bind(id).first<{ severity: string }>();
    const start = (await env.DB.prepare("SELECT COALESCE(MAX(rowid), 0) AS r FROM audit_log").first<{ r: number }>())!.r;
    const r = await call("set_severity", { incident_id: id, severity, actor: "human-spoof" });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content[0].text)).toMatchObject({ incident_id: id, severity, response: "full" });
    expect(await env.DB.prepare("SELECT severity FROM incidents WHERE id = ?").bind(id).first()).toEqual({ severity });
    const row = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? ORDER BY rowid DESC").bind(id)
      .first<{ body: string }>();
    // Setting the severity it already has is a no-op: no timeline entry.
    if (before?.severity !== severity) expect(row!.body).toContain("Severity set to");
    else expect(row?.body ?? "").not.toContain("Severity set to");
    const a = await audit(id, "incident.severity.set");
    // ...and no audit entry either (#485).
    if (before?.severity === severity) {
      const fresh = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_id = ? AND action = ? AND rowid > ?")
        .bind(id, "incident.severity.set", start).first<{ n: number }>();
      expect(fresh!.n).toBe(0);
      return;
    }
    expect(a).toMatchObject({ actor: `mcp:${AGENT}`, source: "mcp" });
    expect(JSON.parse(a!.detail)).toEqual({ severity, agent_token_id: TOKEN_ID });
  });

  it("set_regions and set_components refuse a missing or null list and change nothing (#568)", async () => {
    const id = await raise();
    const cmp = (await env.DB.prepare("SELECT id FROM components ORDER BY name LIMIT 1").first<{ id: string }>())!;
    const stored = () => env.DB.prepare("SELECT regions, components FROM incidents WHERE id = ?").bind(id).first();
    expect((await call("set_regions", { incident_id: id, regions: ["au"] })).isError).toBe(false);
    expect((await call("set_components", { incident_id: id, components: [cmp.id] })).isError).toBe(false);
    const before = await stored();

    for (const [tool, key] of [["set_regions", "regions"], ["set_components", "components"]] as const) {
      for (const args of [{}, { [key]: null }]) {
        const r = await call(tool, { incident_id: id, ...args });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain(`${key} is required`);
      }
    }
    expect(await stored()).toEqual(before);

    expect((await call("set_regions", { incident_id: id, regions: [] })).isError).toBe(false);
    expect((await call("set_components", { incident_id: id, components: [] })).isError).toBe(false);
    expect(await stored()).not.toEqual(before);
  });

  it("set_severity, set_regions and set_components audit only a real change (#485)", async () => {
    const id = await raise();
    const cmp = (await env.DB.prepare("SELECT id FROM components ORDER BY name LIMIT 1").first<{ id: string }>())!;
    // Count only this test's entries: the shared D1 may hold older rows for a reused id.
    const start = (await env.DB.prepare("SELECT COALESCE(MAX(rowid), 0) AS r FROM audit_log").first<{ r: number }>())!.r;
    const count = async (action: string) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_id = ? AND action = ? AND rowid > ?")
        .bind(id, action, start).first<{ n: number }>())!.n;

    // The incident is already SEV3: setting SEV3 again changes nothing.
    expect((await call("set_severity", { incident_id: id, severity: "sev3" })).isError).toBe(false);
    expect(await count("incident.severity.set")).toBe(0);
    expect((await call("set_severity", { incident_id: id, severity: "sev2" })).isError).toBe(false);
    expect((await call("set_severity", { incident_id: id, severity: "sev2" })).isError).toBe(false);
    expect(await count("incident.severity.set")).toBe(1);

    expect((await call("set_regions", { incident_id: id, regions: ["au"] })).isError).toBe(false);
    expect((await call("set_regions", { incident_id: id, regions: ["au"] })).isError).toBe(false);
    expect(await count("incident.regions.set")).toBe(1);

    expect((await call("set_components", { incident_id: id, components: [cmp.id] })).isError).toBe(false);
    expect((await call("set_components", { incident_id: id, components: [cmp.id] })).isError).toBe(false);
    expect((await call("set_components", { incident_id: id, components: [cmp.id, cmp.id] })).isError).toBe(false);
    expect(await count("incident.components.set")).toBe(1);
  });

  it.each([
    ["post_update", {}],
    ["post_update", { body: "   " }],
    // Zero-width characters alone are no text (#483).
    ["post_update", { body: " \u200B\u200C\u200D\u2060\uFEFF " }],
    ["post_update", { body: 42 }],
    ["post_update", { body: "x".repeat(4001) }],
    ["set_status", {}],
    ["set_status", { status: "resolved" }],
    ["set_status", { status: "closed" }],
    ["set_status", { status: "unknown" }],
    ["set_status", { status: "monitoring", note: 42 }],
    ["set_status", { status: "monitoring", note: "x".repeat(4001) }],
    ["set_severity", {}],
    ["set_severity", { severity: "sev9" }],
    ["set_severity", { severity: 1 }],
  ] as [string, Record<string, unknown>][])("rejects invalid %s input without mutation (case %#)", async (name, args) => {
    const id = await raise();
    const before = await snapshot(id);
    const r = await call(name, { incident_id: id, ...args });
    expect(r.isError).toBe(true);
    if (args.status === "resolved") expect(r.content[0].text).toContain("human-only");
    expect(await snapshot(id)).toEqual(before);
  });

  it.each(mutations)("$name refuses missing, malformed and unknown incident ids without mutation", async ({ name, args }) => {
    const id = await raise();
    const before = await snapshot(id);
    const unknown = "INC-mcplive-nope";
    const missingBefore = await snapshot(unknown);
    for (const incident_id of [undefined, 42, "   ", unknown]) {
      expect((await call(name, { incident_id, ...args })).isError).toBe(true);
    }
    expect(await snapshot(id)).toEqual(before);
    expect(await snapshot(unknown)).toEqual(missingBefore);
  });

  it("refuses all changes to a resolved incident without mutation", async () => {
    const id = await raise();
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(id).run();
    const before = await snapshot(id);
    for (const { name, args } of mutations) {
      expect((await call(name, { incident_id: id, ...args })).isError).toBe(true);
      expect(await snapshot(id)).toEqual(before);
    }
  });

  it("rejects attempts to call resolve/close tools without mutation", async () => {
    const id = await raise();
    const before = await snapshot(id);
    for (const name of ["resolve_incident", "close_incident"]) {
      const res = await request(name, { incident_id: id });
      expect(await res.json()).toMatchObject({ error: { code: -32602 } });
    }
    expect(await snapshot(id)).toEqual(before);
  });

  it("two active tokens with the same name are told apart in the audit log by token id (#328)", async () => {
    const twin = await createAgentToken(env as any, AGENT, CREATOR);
    let id = "";
    try {
      expect(twin.agent.id).not.toBe(TOKEN_ID);
      id = await raise();
      const first = await request("post_update", { incident_id: id, body: "From the first token" });
      expect(first.status).toBe(200);
      const second = await request("post_update", { incident_id: id, body: "From the second token" }, twin.token);
      expect(second.status).toBe(200);
      const rows = (await env.DB.prepare("SELECT actor, detail FROM audit_log WHERE target_id = ? AND action = 'incident.update.post' ORDER BY rowid")
        .bind(id).all<{ actor: string; detail: string }>()).results;
      expect(rows.map((r) => r.actor)).toEqual([`mcp:${AGENT}`, `mcp:${AGENT}`]);
      expect(rows.map((r) => JSON.parse(r.detail).agent_token_id)).toEqual([TOKEN_ID, twin.agent.id]);
      // The id is the token's row id, never the secret.
      for (const r of rows) {
        expect(r.detail).not.toContain(TOKEN);
        expect(r.detail).not.toContain(twin.token);
      }
    } finally {
      await revokeAgentToken(env as any, twin.agent.id);
      // Close it so a later raise() in this file isn't deduped onto this incident.
      if (id) await resolveIncident(env as any, id, "Resolved by the test");
    }
  });

  it.each(["missing", "invalid", "revoked", "offboarded", "membership-unavailable"])(
    "refuses every live mutation for %s credentials without mutation", async (mode) => {
      const id = await raise();
      const before = await snapshot(id);
      let token: string | null = TOKEN;
      if (mode === "missing") token = null;
      if (mode === "invalid") token = "not-an-agent-token";
      if (mode === "revoked") {
        const created = await createAgentToken(env as any, AGENT, CREATOR);
        await revokeAgentToken(env as any, created.agent.id);
        token = created.token;
      }
      if (mode === "offboarded") {
        __setUsergroupClient({ listUsers: async () => [], setUsers: async () => {} });
      }
      if (mode === "membership-unavailable") {
        __setUsergroupClient({ listUsers: async () => { throw new Error("Slack unavailable"); }, setUsers: async () => {} });
      }
      for (const { name, args } of mutations) {
        expect((await request(name, { incident_id: id, ...args }, token)).status).toBe(401);
        expect(await snapshot(id)).toEqual(before);
      }
    },
  );
});

// Regression for the preflight/mutation race: a human resolves AFTER the tool's
// open-only preflight read but BEFORE its mutation. The binding check must run at
// the mutation (serialized with resolve in the incident DO), not in the preflight.
describe("MCP live-response tools: resolve between preflight and mutation", () => {
  const PREFLIGHT = "SELECT status FROM incidents WHERE id = ?";

  /** Make the tool's preflight read return "open", then resolve before it continues. */
  function resolveAfterPreflight(id: string) {
    const original = D1Db.prototype.get;
    let fired = false;
    return vi.spyOn(D1Db.prototype, "get").mockImplementation(async function (this: D1Db, sql: string, params: unknown[] = []) {
      const row = await original.call(this, sql, params);
      if (!fired && sql === PREFLIGHT && params[0] === id) {
        fired = true;
        // Restore first so the resolve path itself uses the real reads.
        vi.mocked(D1Db.prototype.get).mockRestore();
        await resolveIncident(env as any, id, "Resolved by a human");
      }
      return row as any;
    });
  }

  it.each(mutations)("$name is refused with no side effects when resolve lands after preflight", async ({ name, args }) => {
    const id = await raise();
    const spy = resolveAfterPreflight(id);
    const r = await call(name, { incident_id: id, ...args });
    spy.mockRestore();

    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("resolved");
    const inc = await env.DB.prepare("SELECT status, severity, resolved_at FROM incidents WHERE id = ?")
      .bind(id).first<{ status: string; severity: string; resolved_at: string | null }>();
    expect(inc!.status).toBe("resolved");
    expect(inc!.resolved_at).not.toBeNull();
    expect(inc!.severity).toBe("sev3");
    // Nothing after the resolution: no late timeline entry, Slack post or success audit.
    const updates = (await env.DB.prepare("SELECT body, status FROM incident_updates WHERE incident_id = ? ORDER BY rowid").bind(id).all<{ body: string; status: string }>()).results;
    expect(updates[updates.length - 1].status).toBe("resolved");
    expect(updates.some((u) => u.body.includes("(agent)") || u.body.startsWith("Severity set"))).toBe(false);
    expect(slack.posted.some((m) => m.text.includes("(agent)"))).toBe(false);
    const audits = (await env.DB.prepare("SELECT action FROM audit_log WHERE target_id = ? AND actor = ?").bind(id, `mcp:${AGENT}`).all<{ action: string }>()).results;
    expect(audits.map((a) => a.action)).toEqual(["incident.declare"]);
  });

  it("concurrent agent status change and human resolve always end resolved", async () => {
    for (let i = 0; i < 3; i++) {
      const id = await raise();
      await Promise.all([
        call("set_status", { incident_id: id, status: "monitoring" }),
        resolveIncident(env as any, id, "Resolved by a human"),
      ]);
      const inc = await env.DB.prepare("SELECT status, resolved_at FROM incidents WHERE id = ?")
        .bind(id).first<{ status: string; resolved_at: string | null }>();
      expect(inc).toMatchObject({ status: "resolved" });
      expect(inc!.resolved_at).not.toBeNull();
    }
  });
});
