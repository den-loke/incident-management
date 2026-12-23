/// <reference types="@cloudflare/workers-types" />
// MCP: agent tokens (web, session-gated), the MCP-over-HTTP endpoint (bearer
// token, checked here) and per-user sign-in through Claude (#382).
import { recordAudit } from "../../audit/log";
import { visibleText } from "../../incidents/visibleText";
import { resolveNames } from "../../slack/directory";
import { dispatchMcp, readMcpBearer, type McpCaller } from "../../mcp/server";
import { authenticateUserToken, authorizationServerMetadata, emaConfig, handleAuthorizeRequest, handleTokenRequest, protectedResourceMetadata, wwwAuthenticate } from "../../mcp/userAuth";
import { authorizeAgent, canManageAgentTokens, createAgentToken, listAgentTokens, revokeAgentToken } from "../../mcp/agentTokens";
import { Body, refuse, pathParam } from "../validate";
import { json } from "../respond";
import { authed, open, type Route } from "../router";

export const mcpRoutes: Route[] = [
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
    // Agents are named in Slack and the timeline by agent_name alone, so a
    // name of only zero-width characters is no name at all (#491).
    const agentName = visibleText((await Body.from(request)).string("agent_name", NAME_RULE, { trim: true }));
    if (!agentName || agentName.length > 120) refuse(NAME_RULE);
    const created = await createAgentToken(env, agentName, session.user_id);
    await recordAudit(env, { actor: `web:${session.user_id}`, action: "mcp_agent_token.create", target_type: "mcp_agent", target_id: created.agent.id, detail: { agent_name: agentName } });
    return json(created, 201);
  }),
  authed("DELETE", /^\/api\/mcp-agents\/([^/]+)$/, async ({ env, session, params }) => {
    if (!(await canManageAgentTokens(env, session.user_id))) return json({ error: "forbidden_not_engineering" }, 403);
    const id = pathParam(params[1]);
    if (!await revokeAgentToken(env, id)) return json({ error: "not_found" }, 404);
    await recordAudit(env, { actor: `web:${session.user_id}`, action: "mcp_agent_token.revoke", target_type: "mcp_agent", target_id: id });
    return json({ ok: true });
  }),

  // --- MCP-over-HTTP; credentials resolve to a provisioned agent and all
  // requests are attributed to that immutable agent name. ---
  // Only POST is offered (no server-to-client stream), so every other method is a 405 (#327).
  open("*", "/mcp", ({ request }) =>
    request.method === "POST"
      ? null
      : new Response(JSON.stringify({ error: "method_not_allowed" }), {
          status: 405,
          headers: { Allow: "POST", "content-type": "application/json" },
        }),
  ),
  // Per-user sign-in through Claude (#382): discovery documents and the token
  // endpoint exist only while MCP_EMA_ISSUER and MCP_ALLOWED_EMAIL_DOMAIN are set.
  open("GET", /^\/\.well-known\/oauth-protected-resource(?:\/mcp)?$/, ({ env, url }) => {
    if (!emaConfig(env)) return json({ error: "not_found" }, 404);
    return json(protectedResourceMetadata(url.origin));
  }),
  open("GET", "/.well-known/oauth-authorization-server", ({ env, url }) => {
    if (!emaConfig(env)) return json({ error: "not_found" }, 404);
    return json(authorizationServerMetadata(url.origin));
  }),
  // Advertised in the metadata so Claude's discovery completes (#588); always
  // answers with an OAuth error, since sign-in is Enterprise Managed Auth only.
  open("GET", "/oauth/authorize", ({ env }) => (emaConfig(env) ? handleAuthorizeRequest() : json({ error: "not_found" }, 404))),
  open("POST", "/oauth/authorize", ({ env }) => (emaConfig(env) ? handleAuthorizeRequest() : json({ error: "not_found" }, 404))),
  open("POST", "/oauth/token", ({ request, env }) =>
    handleTokenRequest(request, env, async (o) => {
      if (o.ok) {
        await recordAudit(env, { actor: `claude:${o.slackUserId}`, action: "mcp_user_token.issue", target_type: "mcp_user", target_id: o.slackUserId, source: "mcp", detail: { sub: o.sub } });
      } else if (o.verified) {
        // Only refusals of a genuinely signed assertion; unsigned junk isn't logged.
        await recordAudit(env, { actor: "system:mcp-auth", action: "mcp_user_token.refuse", source: "mcp", detail: { reason: o.reason, sub: o.sub ?? null } });
      }
    }),
  ),

  open("POST", "/mcp", async ({ request, env, url }) => {
    const bearer = readMcpBearer(request.headers);
    // A minted agent token, or an access token issued to a person (#382).
    let caller: McpCaller | null = null;
    const agent = bearer ? await authorizeAgent(env, bearer) : null;
    if (agent) caller = { kind: "agent", agentName: agent.agent_name, tokenId: agent.id };
    else if (bearer) {
      const person = await authenticateUserToken(env, bearer);
      if (person) caller = { kind: "user", slackUserId: person.slackUserId, sub: person.sub };
    }
    if (!caller) {
      const res = json({ error: "unauthorized" }, 401);
      if (emaConfig(env)) res.headers.set("www-authenticate", wwwAuthenticate(url.origin));
      return res;
    }
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    if (Array.isArray(payload)) {
      // JSON-RPC: an empty batch is itself an Invalid Request.
      if (!payload.length) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400);
      const out = [];
      for (const req of payload) {
        const res = await dispatchMcp(env, req, caller);
        if (res) out.push(res);
      }
      // A batch of only notifications gets no reply at all, like a single one (#400).
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const res = await dispatchMcp(env, payload, caller);
    return res ? json(res) : new Response(null, { status: 202 });
  }),
];
