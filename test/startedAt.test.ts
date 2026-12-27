import { env, SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { handleSlackCommand, __setCommandsSlackClient } from "../src/slack/commands";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { createAgentToken } from "../src/mcp/agentTokens";
import { __setUsergroupClient } from "../src/teams/service";
import { getIncidentDetail, getIncidentTimeline } from "../src/incidents/read";
import { addIncidentFact } from "../src/incidents/facts";
import { setIncidentStartedAt } from "../src/incidents/startedAt";
import { buildIncidentContext, renderContext } from "../src/incidents/answerer";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import type { Env } from "../src/env";

// When the problem really began (#606): optional, at or before the raise; the
// raised time never changes; time to detect = started → raised.
const E = env as unknown as Env;
const SIGNING = "e2e-signing-secret";
const PERSON = "U0STARTUSER";
const CREATOR = "U0STARTAGNT";
const created: string[] = [];
let slack: FakeSlackClient;
let TOKEN = "";

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function slash(text: string, channel: string): Promise<string> {
  const raw = new URLSearchParams({ command: "/incident", text, user_id: PERSON, channel_id: channel, trigger_id: "t" }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SIGNING), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = "v0=" + hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`)));
  const ctx = createExecutionContext();
  const res = await handleSlackCommand(
    new Request("https://x/slack/commands", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig }, body: raw }),
    E,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return ((await res.json()) as { text?: string }).text ?? "";
}
async function mcp(name: string, args: Record<string, unknown>) {
  const res = await SELF.fetch("https://x/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return ((await res.json()) as any).result as { isError?: boolean; content: { text: string }[] };
}
async function declare(name: string) {
  const r = await declareIncident(E, name);
  created.push(r.incidentId);
  const row = await env.DB.prepare("SELECT created_at FROM incidents WHERE id = ?").bind(r.incidentId).first<{ created_at: string }>();
  return { ...r, raised: row!.created_at };
}
const before = (iso: string, minutes: number) => new Date(Date.parse(iso) - minutes * 60_000).toISOString();

beforeAll(async () => {
  __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? [CREATOR] : []), setUsers: async () => {} });
  TOKEN = (await createAgentToken(E, "start-helper", CREATOR)).token;
});
beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setDeclareSlackClient(() => slack);
  __setDashboardSlackClient(() => slack);
  __setCommandsSlackClient(() => slack);
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setDeclareSlackClient(undefined);
  __setDashboardSlackClient(undefined);
  __setCommandsSlackClient(undefined);
});
afterAll(async () => {
  __setUsergroupClient(null);
  for (const id of created) {
    for (const t of ["incident_facts", "incident_updates", "incident_roles", "incident_channels", "incident_messages"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
  await env.DB.prepare("DELETE FROM mcp_agent_tokens WHERE created_by = ?").bind(CREATOR).run();
});

describe("problem started at (#606)", () => {
  it("is empty by default; MCP sets it; time to detect and the total from the start appear; the raise never moves", async () => {
    const { incidentId, raised } = await declare("Started: mcp");
    expect((await getIncidentDetail(E, incidentId))!.durations).toMatchObject({ time_to_detect_seconds: null, total_from_start_seconds: null });

    const start = before(raised, 180);
    const r = await mcp("set_started_at", { incident_id: incidentId, started_at: start.replace("Z", "+00:00") });
    expect(r.isError).toBeFalsy();
    const d = (await getIncidentDetail(E, incidentId))!;
    expect(d.created_at).toBe(raised);
    expect(d.durations.time_to_detect_seconds).toBe(180 * 60);
    expect(d.durations.total_from_start_seconds).toBeGreaterThanOrEqual(180 * 60);
    expect(d.durations.total_seconds).toBeLessThan(60); // still from the raise
    const t = (await getIncidentTimeline(E, incidentId))!;
    expect(t[0]).toMatchObject({ event: "started", created_at: start, body: "The problem started (set by start-helper (agent))." });
    expect(t[1].event).toBe("opened");
    expect(renderContext((await buildIncidentContext(E, incidentId))!)).toContain("Time to detect (problem started → incident raised): 3h");

    // null clears it.
    expect((await mcp("set_started_at", { incident_id: incidentId, started_at: null })).isError).toBeFalsy();
    expect((await getIncidentDetail(E, incidentId))!.started_at).toBeNull();
    expect((await mcp("set_started_at", { incident_id: incidentId, started_at: "2026-12-23 03:00" })).isError).toBe(true);
  });

  it("refuses a start after the raise or more than 30 days before it", async () => {
    const { incidentId, raised } = await declare("Started: refusals");
    expect(await setIncidentStartedAt(E, incidentId, new Date(Date.parse(raised) + 60_000).toISOString(), "web:U1")).toMatchObject({ ok: false, error: "after_raise" });
    expect(await setIncidentStartedAt(E, incidentId, before(raised, 31 * 24 * 60), "web:U1")).toMatchObject({ ok: false, error: "too_early" });
    expect(await setIncidentStartedAt(E, incidentId, raised, "web:U1")).toMatchObject({ ok: true }); // at the raise is fine
  });

  it("a fact dated before the raise doesn't set it", async () => {
    const { incidentId, raised } = await declare("Started: fact");
    await addIncidentFact(E, incidentId, { occurredAt: before(raised, 60), body: "errors began", actor: "web:U1" });
    expect((await getIncidentDetail(E, incidentId))!.started_at ?? null).toBeNull();
  });

  it("/incident started sets it (team zone, UTC in tests) with an ephemeral reply, and clear removes it", async () => {
    const { incidentId, channelId, raised } = await declare("Started: slash");
    const t = new Date(Date.parse(raised) - 2 * 60 * 60 * 1000);
    const when = `${t.toISOString().slice(0, 10)} ${t.toISOString().slice(11, 16)}`;
    const posted = slack.posted.length;
    expect(await slash(`started ${when}`, channelId)).toMatch(/the problem started at .+ Time to detect now runs/);
    expect(slack.posted.length).toBe(posted);
    expect((await getIncidentDetail(E, incidentId))!.started_at).toBe(new Date(Math.floor(t.getTime() / 60000) * 60000).toISOString());
    expect(await slash("started clear", channelId)).toMatch(/^Cleared/);
    expect((await getIncidentDetail(E, incidentId))!.started_at).toBeNull();
    expect(await slash("started whenever", channelId)).toMatch(/couldn't read that time/);
  });

  it("the web sets and clears it", async () => {
    const { incidentId, raised } = await declare("Started: web");
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: PERSON, team_id: "T_E2E", name: "Pat" }), SIGNING)}`;
    const post = (body: unknown) => SELF.fetch(`https://x/api/incidents/${incidentId}/started-at`, { method: "POST", headers: { Cookie: cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ started_at: before(raised, 30) })).status).toBe(200);
    const view = (await (await SELF.fetch(`https://x/api/incidents/${incidentId}`, { headers: { Cookie: cookie } })).json()) as any;
    expect((view.incident ?? view)).toMatchObject({ started_at: before(raised, 30), started_at_by: `web:${PERSON}` });
    expect((await post({ started_at: "yesterday" })).status).toBe(400);
    expect((await post({ started_at: null })).status).toBe(200);
  });
  it("sending the time it already has, or clearing an empty one, changes nothing (#669)", async () => {
    const { incidentId, raised } = await declare("Started: noop");
    const start = before(raised, 60);
    const auditCount = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'incident.started_at.set' AND target_id = ?").bind(incidentId).first<{ n: number }>())!.n;
    expect((await setIncidentStartedAt(E, incidentId, null, "web:Unone"))).toMatchObject({ ok: true, changed: false });
    expect(await auditCount()).toBe(0);
    expect(await setIncidentStartedAt(E, incidentId, start, "mcp:agent-a")).toMatchObject({ ok: true, changed: true });
    // A second person repeats the same time: the first keeps the credit.
    expect(await setIncidentStartedAt(E, incidentId, start.replace("Z", "+00:00"), "mcp:agent-b")).toMatchObject({ ok: true, changed: false, startedAt: start });
    expect((await getIncidentDetail(E, incidentId))).toMatchObject({ started_at: start, started_at_by: "mcp:agent-a" });
    // Through MCP: no audit entry, and the result says unchanged.
    const r = await mcp("set_started_at", { incident_id: incidentId, started_at: start });
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r)).toContain("unchanged");
    expect(await auditCount()).toBe(0);
  });
});
