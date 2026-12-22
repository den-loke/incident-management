import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __setUsergroupClient } from "../src/teams/service";

// Unique ids for this file (shared D1, isolatedStorage:false).
const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";
const ENG = "U_MCPAUTH_ENG";
const OUTSIDER = "U_MCPAUTH_OUT";
const AGENT_PREFIX = "mcpauth-";

let engMembers: string[] = [];

async function cookieFor(userId: string) {
  return `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: userId, team_id: TEAM, name: userId }), SECRET)}`;
}

async function api(method: string, path: string, userId: string | null, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (userId) headers.Cookie = await cookieFor(userId);
  return SELF.fetch(`https://x${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function mint(name: string, userId = ENG) {
  const res = await api("POST", "/api/mcp-agents", userId, { agent_name: `${AGENT_PREFIX}${name}` });
  expect(res.status).toBe(201);
  return (await res.json()) as { token: string; agent: { id: string } };
}

function mcp(token: string, body: unknown) {
  return SELF.fetch("https://x/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  engMembers = [ENG];
  __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? engMembers : []), setUsers: async () => {} });
  __setIncidentClientOverrides({ slack: () => new FakeSlackClient(true), summarizer: () => new FakeSummarizer(true) });
});
afterEach(() => {
  __setUsergroupClient(null);
  __resetIncidentClientOverrides();
});
afterAll(async () => {
  await env.DB.prepare("DELETE FROM mcp_agent_tokens WHERE agent_name LIKE ?").bind(`${AGENT_PREFIX}%`).run();
  await env.DB.prepare("DELETE FROM audit_log WHERE actor LIKE ?").bind(`mcp:${AGENT_PREFIX}%`).run();
  await env.DB.prepare("DELETE FROM audit_log WHERE actor IN (?, ?)").bind(`web:${ENG}`, `web:${OUTSIDER}`).run();
});

describe("MCP agent token management", () => {
  it("requires a session for list, create and revoke", async () => {
    expect((await api("GET", "/api/mcp-agents", null)).status).toBe(401);
    expect((await api("POST", "/api/mcp-agents", null, { agent_name: "x" })).status).toBe(401);
    expect((await api("DELETE", "/api/mcp-agents/whatever", null)).status).toBe(401);
  });

  it("only Engineering members can mint or revoke", async () => {
    const created = await mint("owned");
    expect((await api("POST", "/api/mcp-agents", OUTSIDER, { agent_name: `${AGENT_PREFIX}nope` })).status).toBe(403);
    expect((await api("DELETE", `/api/mcp-agents/${created.agent.id}`, OUTSIDER)).status).toBe(403);
    const list = (await (await api("GET", "/api/mcp-agents", OUTSIDER)).json()) as { can_manage: boolean; agents: { id: string; created_by: string }[] };
    expect(list.can_manage).toBe(false);
    expect(list.agents.find((a) => a.id === created.agent.id)?.created_by).toBe(ENG);
  });

  it("refuses a name made only of zero-width characters and strips invisible padding (#491)", async () => {
    for (const agent_name of ["\u200B\u200B", " \u200C\u2060\uFEFF ", "\u180E\u200D"]) {
      const res = await api("POST", "/api/mcp-agents", ENG, { agent_name });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(/between 1 and 120/);
    }
    const padded = await api("POST", "/api/mcp-agents", ENG, { agent_name: `\u200B${AGENT_PREFIX}${"p".repeat(120 - AGENT_PREFIX.length)}\u2060` });
    expect(padded.status).toBe(201);
    const created = (await padded.json()) as { agent: { agent_name: string } };
    expect(created.agent.agent_name).toBe(`${AGENT_PREFIX}${"p".repeat(120 - AGENT_PREFIX.length)}`);
  });

  it("revoking via the route disables the token for /mcp", async () => {
    const created = await mint("revoked");
    expect((await mcp(created.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
    expect((await api("DELETE", `/api/mcp-agents/${created.agent.id}`, ENG)).status).toBe(200);
    expect((await mcp(created.token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);
  });

  it("a token stops working when its creator leaves Engineering", async () => {
    const created = await mint("leaver");
    expect((await mcp(created.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
    engMembers = []; // creator removed from the group (or the workspace)
    expect((await mcp(created.token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);
    engMembers = [ENG]; // back on the team: the token wasn't destroyed
    expect((await mcp(created.token, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(200);
  });
});

describe("raise_incident", () => {
  it("raises an incident and audits the agent as the actor", async () => {
    const created = await mint("raiser");
    const res = await mcp(created.token, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "raise_incident", arguments: { name: "MCP raised test incident", severity: "sev3" } },
    });
    const body = (await res.json()) as { result: { isError: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBe(false);
    const { incident_id } = JSON.parse(body.result.content[0].text) as { incident_id: string };
    expect(incident_id).toBeTruthy();
    const row = await env.DB.prepare("SELECT actor, source FROM audit_log WHERE action = 'incident.declare' AND target_id = ?")
      .bind(incident_id).first<{ actor: string; source: string }>();
    expect(row).toEqual({ actor: `mcp:${AGENT_PREFIX}raiser`, source: "mcp" });
    for (const t of ["incident_updates", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(incident_id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(incident_id).run();
  });
});
