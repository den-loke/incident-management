import { env, SELF } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentToken } from "../src/mcp/agentTokens";
import { __setUsergroupClient } from "../src/teams/service";

// Unique per file: shared D1 (isolatedStorage:false).
const CREATOR = "U_MCP_TEST_CREATOR";
const AGENT_NAME = "mcp-test-agent";
let TOKEN = "";
let AGENT_ID = "";
beforeAll(async () => {
  // The token's creator must be on Engineering (S_ENG_E2E in vitest.config.ts).
  __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? [CREATOR] : []), setUsers: async () => {} });
  const created = await createAgentToken(env as any, AGENT_NAME, CREATOR);
  TOKEN = created.token;
  AGENT_ID = created.agent.id;
});
afterAll(async () => {
  __setUsergroupClient(null);
  await env.DB.prepare("DELETE FROM mcp_agent_tokens WHERE created_by = ?").bind(CREATOR).run();
});

async function rpc(body: unknown, token: string | null = TOKEN) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return SELF.fetch("https://x/mcp", { method: "POST", headers, body: JSON.stringify(body) });
}

describe("MCP connector (/mcp)", () => {
  it("rejects a missing/wrong bearer token", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, null)).status).toBe(401);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "nope")).status).toBe(401);
  });

  it("initialize returns protocol + serverInfo", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(body.result.serverInfo.name).toBe("incident-management");
    expect(typeof body.result.protocolVersion).toBe("string");
  });

  it("tools/list includes live-response actions but no resolve or close actions", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    const names = body.result.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "add_timeline_fact",
      "get_draft_report_data",
      "get_incident",
      "get_incident_timeline",
      "get_insights",
      "get_report",
      "list_follow_ups",
      "list_incidents",
      "post_update",
      "raise_incident",
      "set_components",
      "set_regions",
      "set_severity",
      "set_started_at",
      "set_status",
    ]);
    expect(names.some((name) => /resolve|close/i.test(name))).toBe(false);
  });

  it("rejects a raise request without a required incident name", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "raise_incident", arguments: {} } });
    const body = await response.json() as { result: { isError: boolean } };
    expect(body.result.isError).toBe(true);
  });

  it("does not store plaintext agent credentials", async () => {
    const row = await env.DB.prepare("SELECT token_hash FROM mcp_agent_tokens WHERE agent_name = ?").bind(AGENT_NAME).first<{ token_hash: string }>();
    expect(row?.token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(row?.token_hash).not.toBe(TOKEN);
  });

  it("tools/call get_report returns JSON text content", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_report", arguments: { period: "all" } },
    });
    const body = (await res.json()) as { result: { content: { type: string; text: string }[]; isError: boolean } };
    expect(body.result.isError).toBe(false);
    const parsed = JSON.parse(body.result.content[0].text) as { opened: number; open_now: number };
    expect(typeof parsed.opened).toBe("number");
    expect(typeof parsed.open_now).toBe("number");
  });

  it("tools/call list_incidents accepts filters", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "list_incidents", arguments: { severity: "sev1", limit: 5 } },
    });
    const body = (await res.json()) as { result: { content: { text: string }[] } };
    const parsed = JSON.parse(body.result.content[0].text) as { incidents: unknown[] };
    expect(Array.isArray(parsed.incidents)).toBe(true);
  });

  it("list_incidents says how to list archived incidents, and marks them (#670)", async () => {
    const id = "INC-MCP670";
    await env.DB.prepare(
      "INSERT OR IGNORE INTO incidents (id, name, status, severity, is_drill, created_at, resolved_at, archived_at) VALUES (?1, '[DRILL] mcp670', 'resolved', 'sev3', 1, ?2, ?2, ?2)",
    ).bind(id, new Date().toISOString()).run();
    try {
      const list = await rpc({ jsonrpc: "2.0", id: 42, method: "tools/list" });
      const tools = ((await list.json()) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { description: string }> } }[] } }).result.tools;
      expect(tools.find((t) => t.name === "list_incidents")!.inputSchema.properties.include_archived.description).toMatch(/Needs include_drills: true/);
      const res = await rpc({ jsonrpc: "2.0", id: 43, method: "tools/call", params: { name: "list_incidents", arguments: { include_drills: true, include_archived: true, limit: 500 } } });
      const parsed = JSON.parse(((await res.json()) as { result: { content: { text: string }[] } }).result.content[0].text) as { incidents: { id: string; archived: boolean }[] };
      expect(parsed.incidents.find((i) => i.id === id)).toMatchObject({ archived: true });
    } finally {
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });

  // #303: an argument the tool cannot use is an error, never silently dropped.
  async function toolError(name: string, args: Record<string, unknown>) {
    const res = await rpc({ jsonrpc: "2.0", id: 40, method: "tools/call", params: { name, arguments: args } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError: boolean; content: { text: string }[] } };
    return body.result.isError ? body.result.content[0].text : null;
  }

  it("raise_incident rejects a severity, routing path or body it cannot use, opening nothing", async () => {
    const title = "mcp303 never raised";
    expect(await toolError("raise_incident", { name: title, severity: "critical" })).toBe("error: severity must be one of sev1, sev2, sev3");
    expect(await toolError("raise_incident", { name: title, severity: 1 })).toMatch(/severity must be one of/);
    expect(await toolError("raise_incident", { name: title, routing_path: "everyone" })).toBe(
      "error: routing_path must be one of internal, external, support",
    );
    expect(await toolError("raise_incident", { name: title, body: 42 })).toBe("error: body must be a string");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents WHERE name = ?").bind(title).first()).toEqual({ n: 0 });
  });

  it("raise_incident refuses a drill tag padded with zero-width characters (#486)", async () => {
    expect(await toolError("raise_incident", { name: "[E2E] \u200B\u200B" })).toMatch(/only a drill tag/);
    expect(await toolError("raise_incident", { name: "\u200B[E2E]" })).toMatch(/only a drill tag/);
    expect(await toolError("raise_incident", { name: "\u200B\u2060" })).toMatch(/between 1 and 200/);
  });

  it("read tools reject bad filters, periods and limits instead of ignoring them", async () => {
    expect(await toolError("list_incidents", { severity: "critical" })).toMatch(/severity must be one of/);
    expect(await toolError("list_incidents", { routing_path: "everyone" })).toMatch(/routing_path must be one of/);
    expect(await toolError("list_incidents", { limit: "2" })).toBe("error: limit must be a whole number");
    expect(await toolError("list_incidents", { limit: 1.5 })).toBe("error: limit must be a whole number");
    expect(await toolError("list_incidents", { include_drills: "yes" })).toBe("error: include_drills must be true or false");
    expect(await toolError("list_incidents", { include_drills: true })).toBeNull();
    expect(await toolError("get_report", { period: "1y" })).toBe("error: period must be one of 7d, 30d, 90d, all");
    expect(await toolError("get_insights", { period: 30 })).toMatch(/period must be one of/);
    expect(await toolError("list_follow_ups", { open_only: "false" })).toBe("error: open_only must be true or false");
    // Leaving them out (or null) still means the defaults.
    expect(await toolError("list_incidents", { severity: null, limit: null })).toBeNull();
    expect(await toolError("get_report", {})).toBeNull();
    expect(await toolError("list_follow_ups", { open_only: false })).toBeNull();
  });

  it("list_incidents clamps limit to 1..500", async () => {
    const list = async (limit: number) => {
      const res = await rpc({ jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "list_incidents", arguments: { limit } } });
      const body = (await res.json()) as { result: { isError: boolean; content: { text: string }[] } };
      expect(body.result.isError).toBe(false);
      return (JSON.parse(body.result.content[0].text) as { incidents: unknown[] }).incidents.length;
    };
    expect(await list(-1)).toBeLessThanOrEqual(1);
    expect(await list(0)).toBeLessThanOrEqual(1);
    expect(await list(100000)).toBeLessThanOrEqual(500);
  });

  it("a request that is not an object is an Invalid Request, not a crash", async () => {
    for (const bad of [null, 7, "ping", {}, { jsonrpc: "2.0", id: 9 }]) {
      const res = await rpc(bad);
      expect(res.status).toBeLessThan(500);
      expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32600);
    }
    const noMethod = (await (await rpc({ jsonrpc: "2.0", id: 9 })).json()) as { id: number };
    expect(noMethod.id).toBe(9);
    const empty = await rpc([]);
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: { code: number } }).error.code).toBe(-32600);
  });

  it("a batch answers its good items and marks the bad ones Invalid Request", async () => {
    const res = await rpc([1, null, [], { jsonrpc: "2.0", id: 12, method: "ping" }]);
    expect(res.status).toBe(200);
    const arr = (await res.json()) as { id: number | null; error?: { code: number }; result?: unknown }[];
    expect(arr).toHaveLength(4);
    expect(arr.filter((r) => r.error?.code === -32600)).toHaveLength(3);
    expect(arr.find((r) => r.id === 12)?.result).toEqual({});
  });

  it("tools/call arguments must be an object", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "list_incidents", arguments: [1] } });
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32602);
  });

  it("unknown tool → JSON-RPC error; unknown method → method-not-found", async () => {
    const t = (await (await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } })).json()) as {
      error?: { code: number };
    };
    expect(t.error?.code).toBe(-32602);
    const m = (await (await rpc({ jsonrpc: "2.0", id: 6, method: "bogus/method" })).json()) as { error?: { code: number } };
    expect(m.error?.code).toBe(-32601);
  });

  it("a notification (no id) gets a 202 and no body", async () => {
    const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
  });

  it("ping, initialize and tools/list sent as notifications get no reply (#400)", async () => {
    for (const method of ["ping", "initialize", "tools/list"]) {
      const res = await rpc({ jsonrpc: "2.0", method });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("");
      expect((await rpc({ jsonrpc: "2.0", id: null, method })).status).toBe(202);
    }
  });

  it("a tools/call notification still runs the tool but gets no reply, even on error (#400)", async () => {
    const res = await rpc({ jsonrpc: "2.0", method: "tools/call", params: { name: "list_follow_ups", arguments: {} } });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    const bad = await rpc({ jsonrpc: "2.0", method: "tools/call", params: { name: "nope" } });
    expect(bad.status).toBe(202);
    // The tool itself still runs: swap a read-only tool's handler for a counter.
    const { dispatchMcp, MCP_TOOLS } = await import("../src/mcp/server");
    const tool = MCP_TOOLS.find((t) => t.name === "list_follow_ups")!;
    const original = tool.handler;
    let runs = 0;
    tool.handler = async () => { runs++; return { ok: true }; };
    try {
      const reply = await dispatchMcp(env as any, { jsonrpc: "2.0", method: "tools/call", params: { name: "list_follow_ups", arguments: {} } }, AGENT_NAME);
      expect(reply).toBeNull();
      expect(runs).toBe(1);
      const failing = await dispatchMcp(env as any, { jsonrpc: "2.0", method: "tools/call", params: { name: "list_follow_ups", arguments: [] } }, AGENT_NAME);
      expect(failing).toBeNull();
    } finally {
      tool.handler = original;
    }
  });

  it("a batch drops replies to tools/call notifications, and a notification-only batch gets 202 (#400)", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", id: 20, method: "ping" },
      { jsonrpc: "2.0", method: "tools/call", params: { name: "list_follow_ups", arguments: {} } },
      { jsonrpc: "2.0", id: 21, method: "ping" },
    ]);
    const arr = (await res.json()) as { id: number }[];
    expect(arr.map((r) => r.id).sort()).toEqual([20, 21]);
    const only = await rpc([{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", method: "ping" }]);
    expect(only.status).toBe(202);
    expect(await only.text()).toBe("");
  });

  it("GET and other non-POST methods on /mcp answer 405 with Allow: POST, with or without a token", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await SELF.fetch("https://x.example/mcp", { method, headers: { accept: "text/event-stream" } });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      expect(res.headers.get("content-type")).not.toContain("text/html");
    }
  });

  it("handles a JSON-RPC batch, dropping notification replies", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", id: 10, method: "tools/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 11, method: "ping" },
    ]);
    const arr = (await res.json()) as { id: number }[];
    expect(arr.map((r) => r.id).sort()).toEqual([10, 11]); // notification produced no reply
  });

  it("revokes an agent token immediately", async () => {
    const { authenticateAgent, revokeAgentToken } = await import("../src/mcp/agentTokens");
    expect(await authenticateAgent(env as any, TOKEN)).not.toBeNull();
    expect(await revokeAgentToken(env as any, AGENT_ID)).toBe(true);
    expect(await authenticateAgent(env as any, TOKEN)).toBeNull();
  });
});
