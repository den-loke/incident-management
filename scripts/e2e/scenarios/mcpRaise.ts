// An Engineering member mints an MCP agent token, the agent raises an incident,
// and the token is revoked again.
import type { Scenario } from "../harness.ts";
import { check } from "../harness.ts";
import { getIncident, mcpCall, sessionCookie, webApi } from "../app.ts";

export const mcpRaise: Scenario = {
  id: "mcp-raise",
  title: "Engineer mints an MCP token, an agent raises an incident, token revoked",
  async run(ctx) {
    const cookie = sessionCookie(ctx.cfg, ctx.actors.engineer.userId, ctx.teamId);
    const created = await ctx.step("Engineer creates an agent token", async () => {
      const res = await webApi(ctx.cfg, cookie, "POST", "/api/mcp-agents", { agent_name: `e2e-agent-${ctx.runId}` });
      const body = (await res.json()) as { token?: string; agent?: { id: string }; error?: string };
      check(res.status === 201 && body.token && body.agent, `expected 201 with a token, got ${res.status} ${JSON.stringify(body)}`);
      return { token: body.token!, id: body.agent!.id };
    });
    try {
      await ctx.step("Agent raises an incident", async () => {
        const res = await mcpCall(ctx.cfg, created.token, "tools/call", {
          name: "raise_incident",
          arguments: { name: `[E2E] ${ctx.runId} agent-detected error spike`, severity: "sev3" },
        });
        const body = (await res.json()) as { result?: { isError: boolean; content: { text: string }[] } };
        check(res.ok && body.result && !body.result.isError, `raise_incident failed: ${res.status} ${JSON.stringify(body)}`);
        const { incident_id } = JSON.parse(body.result!.content[0].text) as { incident_id: string };
        const st = await getIncident(ctx.cfg, incident_id);
        ctx.trackIncident(incident_id, st.incident.channel);
        check(st.incident.is_drill === 1, `${incident_id} should be a drill`);
      });
    } finally {
      await ctx.step("Engineer revokes the token", async () => {
        const res = await webApi(ctx.cfg, cookie, "DELETE", `/api/mcp-agents/${created.id}`);
        check(res.ok, `revoke: HTTP ${res.status}`);
        const after = await mcpCall(ctx.cfg, created.token, "ping");
        check(after.status === 401, `revoked token still works: HTTP ${after.status}`);
      });
    }
  },
};
