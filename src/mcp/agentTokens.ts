/// <reference types="@cloudflare/workers-types" />
// Per-agent MCP credentials. Only a SHA-256 digest is stored; plaintext is shown
// once at creation. Tokens are minted and revoked by Engineering team members,
// and a token only authenticates while the person who minted it is still on the
// Engineering team, so offboarding someone disables their tokens immediately.
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { isTeamMember } from "../teams/service";

const encoder = new TextEncoder();

async function digest(token: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface AgentToken { id: string; agent_name: string; created_by: string; created_at: string }

/** Who may mint and revoke agent tokens: current Engineering team members. */
export function canManageAgentTokens(env: Env, userId: string): Promise<boolean> {
  return isTeamMember(env, "engineering", userId);
}

/** Look up an active (unrevoked) token. Does NOT check the creator; see authorizeAgent. */
export async function authenticateAgent(env: Env, token: string): Promise<AgentToken | null> {
  const tokenHash = await digest(token);
  return new D1Db(env.DB).get<AgentToken>(
    "SELECT id, agent_name, created_by, created_at FROM mcp_agent_tokens WHERE token_hash = ? AND revoked_at IS NULL",
    [tokenHash],
  );
}

/**
 * Resolve a bearer token to an agent that may act now: the token is active AND
 * its creator is still on the Engineering team. Fails closed: if the team can't
 * be resolved (Slack blip), the request is refused rather than allowed. The token
 * itself is not revoked, so a blip doesn't destroy credentials.
 */
export async function authorizeAgent(env: Env, token: string): Promise<AgentToken | null> {
  const agent = await authenticateAgent(env, token);
  if (!agent) return null;
  if (!(await canManageAgentTokens(env, agent.created_by))) return null;
  return agent;
}

export async function listAgentTokens(env: Env): Promise<AgentToken[]> {
  return new D1Db(env.DB).all<AgentToken>(
    "SELECT id, agent_name, created_by, created_at FROM mcp_agent_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC",
  );
}

export async function createAgentToken(env: Env, agentName: string, createdBy: string): Promise<{ token: string; agent: AgentToken }> {
  const token = `imcp_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  const agent: AgentToken = { id: crypto.randomUUID(), agent_name: agentName, created_by: createdBy, created_at: new Date().toISOString() };
  await new D1Db(env.DB).run(
    "INSERT INTO mcp_agent_tokens (id, agent_name, token_hash, created_by) VALUES (?, ?, ?, ?)",
    [agent.id, agentName, await digest(token), createdBy],
  );
  return { token, agent };
}

export async function revokeAgentToken(env: Env, id: string): Promise<boolean> {
  const db = new D1Db(env.DB);
  const found = await db.get<{ id: string }>("SELECT id FROM mcp_agent_tokens WHERE id = ? AND revoked_at IS NULL", [id]);
  if (!found) return false;
  await db.run("UPDATE mcp_agent_tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?", [id]);
  return true;
}
