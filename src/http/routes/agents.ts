/// <reference types="@cloudflare/workers-types" />
// MCP agent tokens. Listing is open to any signed-in member (so anyone can
// see which agents can act); minting and revoking need Engineering membership.

import { authed, type Route } from "../router";
import { Body, refuse } from "../validate";
import { json } from "../respond";
import { recordAudit } from "../../audit/log";
import { resolveNames } from "../../slack/directory";
import { canManageAgentTokens, createAgentToken, listAgentTokens, revokeAgentToken } from "../../mcp/agentTokens";

export const agentRoutes: Route[] = [
  // --- MCP agent tokens. Listing is open to any signed-in member (so anyone
  // can see which agents can act); minting and revoking need Engineering team
  // membership. Plaintext is returned only once, by POST. ---
  authed(["GET", "POST"], "/api/mcp-agents", async ({ request, env, session }) => {
    if (request.method === "GET") {
      const agents = await listAgentTokens(env);
      const user_names = await resolveNames(env, agents.map((a) => a.created_by));
      const can_manage = await canManageAgentTokens(env, session.user_id);
      return json({ agents, user_names, can_manage });
    }
    if (!(await canManageAgentTokens(env, session.user_id))) return json({ error: "forbidden_not_engineering" }, 403);
    const NAME_RULE = "agent_name must be between 1 and 120 characters";
    const agentName = (await Body.from(request)).string("agent_name", NAME_RULE, { trim: true }) ?? "";
    if (!agentName || agentName.length > 120) refuse(NAME_RULE);
    const created = await createAgentToken(env, agentName, session.user_id);
    await recordAudit(env, { actor: `web:${session.user_id}`, action: "mcp_agent_token.create", target_type: "mcp_agent", target_id: created.agent.id, detail: { agent_name: agentName } });
    return json(created, 201);
  }),

  authed("DELETE", /^\/api\/mcp-agents\/([^/]+)$/, async ({ env, params, session }) => {
    if (!(await canManageAgentTokens(env, session.user_id))) return json({ error: "forbidden_not_engineering" }, 403);
    const id = decodeURIComponent(params[1]);
    if (!await revokeAgentToken(env, id)) return json({ error: "not_found" }, 404);
    await recordAudit(env, { actor: `web:${session.user_id}`, action: "mcp_agent_token.revoke", target_type: "mcp_agent", target_id: id });
    return json({ ok: true });
  }),
];
