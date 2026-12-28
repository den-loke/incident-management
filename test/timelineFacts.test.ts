import { env, SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { postIncidentUpdate, __setDeclareSlackClient } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { handleSlackCommand, __setCommandsSlackClient } from "../src/slack/commands";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { createAgentToken } from "../src/mcp/agentTokens";
import { __setUsergroupClient } from "../src/teams/service";
import { getIncidentDetail, getIncidentTimeline } from "../src/incidents/read";
import { addIncidentFact, parseFactTime, parseTimeStrict, splitWhenAndFact } from "../src/incidents/facts";
import { buildIncidentContext, renderContext } from "../src/incidents/answerer";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import type { Env } from "../src/env";

// Timeline facts (#600): something that happened at a time, added from Slack,
// the web or MCP. Sorted by its own time, possibly before the declare; never a
// status update.
const E = env as unknown as Env;
const SIGNING = "e2e-signing-secret"; // vitest.config.ts
const PERSON = "U0FACTUSER1";
const CREATOR = "U0FACTAGENT";
const created: string[] = [];
let slack: FakeSlackClient;
let TOKEN = "";

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function hmac(data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SIGNING), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}
async function slash(text: string, channel: string): Promise<string> {
  const raw = new URLSearchParams({ command: "/incident", text, user_id: PERSON, channel_id: channel, trigger_id: "t" }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const ctx = createExecutionContext();
  const res = await handleSlackCommand(
    new Request("https://x/slack/commands", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": "v0=" + (await hmac(`v0:${ts}:${raw}`)) },
      body: raw,
    }),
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
const webCookie = async () => `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: PERSON, team_id: "T_E2E", name: "Pat" }), SIGNING)}`;

async function declare(name: string) {
  const r = await declareIncident(E, name);
  created.push(r.incidentId);
  return r;
}
const counts = async (id: string) =>
  env.DB.prepare("SELECT status, last_updated_at, (SELECT COUNT(*) FROM incident_updates WHERE incident_id = ?) AS updates FROM incidents WHERE id = ?")
    .bind(id, id).first<{ status: string; last_updated_at: string | null; updates: number }>();

beforeAll(async () => {
  __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? [CREATOR] : []), setUsers: async () => {} });
  TOKEN = (await createAgentToken(E, "datadog-helper", CREATOR)).token;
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

describe("reading a fact's time (#600)", () => {
  const MEL = "Australia/Melbourne"; // UTC+11 in December
  const now = new Date("2026-12-23T19:00:00Z"); // 06:00 on 24 Dec in Melbourne
  it("reads clock times in the team's zone as the most recent such time", () => {
    expect(parseFactTime("03:00", now, MEL)).toBe("2026-12-23T16:00:00.000Z"); // 03:00 today, Melbourne
    expect(parseFactTime("3am", now, MEL)).toBe("2026-12-23T16:00:00.000Z");
    expect(parseFactTime("3:05pm", now, MEL)).toBe("2026-12-23T04:05:00.000Z"); // 15:05 yesterday: today's is still ahead
    expect(parseFactTime("2026-12-23 03:00", now, MEL)).toBe("2026-12-22T16:00:00.000Z");
    expect(parseFactTime("2026-12-23T03:00:00+11:00", now, MEL)).toBe("2026-12-22T16:00:00.000Z");
    expect(parseFactTime("now", now, MEL)).toBe(now.toISOString());
    for (const bad of ["25:00", "13pm", "yesterday", "3", ""]) expect(parseFactTime(bad, now, MEL)).toBeNull();
  });
  it("refuses a day that doesn't exist instead of rolling it over (#655)", () => {
    for (const bad of ["2026-11-31 03:00", "2026-11-31T03:00:00Z", "2026-11-31T09:00:00+11:00", "2026-02-30 03:00", "2026-00-10 03:00"]) {
      expect(parseFactTime(bad, now, MEL)).toBeNull();
    }
    expect(parseFactTime("2028-02-29 03:00", now, MEL)).not.toBeNull(); // leap day is real
    expect(parseFactTime("2026-11-30 03:00", now, MEL)).not.toBeNull();
    expect(Number.isNaN(parseTimeStrict("2026-11-31T03:00:00Z"))).toBe(true);
    expect(parseTimeStrict("2026-11-30T03:00:00Z")).toBe(Date.parse("2026-11-30T03:00:00Z"));
  });
  it("splits the time off the front of a slash command", () => {
    expect(splitWhenAndFact("03:00 servers started crashing", now, MEL)).toEqual({ occurredAt: "2026-12-23T16:00:00.000Z", body: "servers started crashing" });
    expect(splitWhenAndFact("3am: servers started crashing", now, MEL)?.body).toBe("servers started crashing");
    expect(splitWhenAndFact("2026-12-23 03:00 node restarted", now, MEL)).toEqual({ occurredAt: "2026-12-22T16:00:00.000Z", body: "node restarted" });
    expect(splitWhenAndFact("servers crashed", now, MEL)).toBeNull();
  });
});

describe("timeline facts (#600)", () => {
  it("MCP add_timeline_fact puts a fact before the opened entry, changes nothing else and posts nothing", async () => {
    const { incidentId, channelId } = await declare("Fact: checkout crashing");
    const before = await counts(incidentId);
    const posted = slack.posted.length;
    const declaredAt = (await env.DB.prepare("SELECT created_at FROM incidents WHERE id = ?").bind(incidentId).first<{ created_at: string }>())!.created_at;
    const earlier = new Date(Date.parse(declaredAt) - 3 * 60 * 60 * 1000).toISOString().replace("Z", "+00:00");

    const r = await mcp("add_timeline_fact", { incident_id: incidentId, occurred_at: earlier, fact: "checkout-api error rate rose above 5%" });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0].text)).toMatchObject({ incident_id: incidentId, added: true });

    const timeline = (await getIncidentTimeline(E, incidentId))!;
    expect(timeline[0]).toMatchObject({ event: "fact", body: "checkout-api error rate rose above 5%", added_by: "datadog-helper (agent)", added_later: true });
    expect(timeline[1].event).toBe("opened");
    // Not an update: same status, no new update row, no latest-update bump, nothing in Slack.
    expect(await counts(incidentId)).toEqual(before);
    expect(slack.posted.length).toBe(posted);
    expect(slack.posted.some((m) => m.channel === channelId && m.text.includes("error rate"))).toBe(false);
  });

  it("a fact carries the status in force when it happened, not the current one (#702)", async () => {
    const { incidentId } = await declare("Fact: status at the time");
    const base = Date.parse("2026-12-20T10:00:00.000Z");
    const at = (min: number) => new Date(base + min * 60_000).toISOString();
    await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id = ?").bind(incidentId).run();
    await env.DB.prepare("UPDATE incidents SET created_at = ?, status = 'resolved', resolved_at = ? WHERE id = ?")
      .bind(at(0), at(30), incidentId).run();
    for (const [min, status] of [[10, "identified"], [20, "monitoring"], [30, "resolved"]] as const) {
      await env.DB.prepare("INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(`iu_702_${min}`, incidentId, `now ${status}`, status, at(min)).run();
    }
    for (const [min, body] of [[-60, "before the declare"], [5, "before any change"], [15, "between changes"], [20, "at a change"], [40, "after the resolve"]] as const) {
      expect((await addIncidentFact(E, incidentId, { occurredAt: at(min), body, actor: "web:U1" })).ok).toBe(true);
    }

    const facts = (t: { event?: string; body: string; status: string }[]) =>
      t.filter((u) => u.event === "fact").map((u) => [u.body, u.status]);
    const expected = [
      ["before the declare", "investigating"],
      ["before any change", "investigating"],
      ["between changes", "identified"],
      ["at a change", "monitoring"],
      ["after the resolve", "resolved"],
    ];
    expect(facts((await getIncidentTimeline(E, incidentId))!)).toEqual(expected);
    expect(facts((await getIncidentDetail(E, incidentId))!.updates)).toEqual(expected);
  });

  it("MCP refuses a time without a zone, a future time and an empty fact", async () => {
    const { incidentId } = await declare("Fact: refusals");
    expect((await mcp("add_timeline_fact", { incident_id: incidentId, occurred_at: "2026-12-23 03:00", fact: "x" })).isError).toBe(true);
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    expect((await mcp("add_timeline_fact", { incident_id: incidentId, occurred_at: future, fact: "x" })).content[0].text).toMatch(/future/);
    expect((await mcp("add_timeline_fact", { incident_id: incidentId, occurred_at: new Date().toISOString(), fact: "  " })).isError).toBe(true);
    expect((await mcp("add_timeline_fact", { incident_id: "INC-nope", occurred_at: new Date().toISOString(), fact: "x" })).isError).toBe(true);
    expect((await getIncidentTimeline(E, incidentId))!.some((u) => u.event === "fact")).toBe(false);
  });

  it("refuses a fact more than 30 days before the declare", async () => {
    const { incidentId } = await declare("Fact: too early");
    const r = await addIncidentFact(E, incidentId, { occurredAt: "2020-01-01T00:00:00Z", body: "long ago", actor: "web:U1" });
    expect(r).toMatchObject({ ok: false, error: "too_early" });
  });

  it("/incident fact records a fact in the channel's incident, with an ephemeral confirmation only", async () => {
    const { incidentId, channelId } = await declare("Fact: slash");
    const posted = slack.posted.length;
    const reply = await slash("fact now payments provider restarted a node", channelId);
    expect(reply).toMatch(/^Fact added to INC-\d+'s timeline at .+: “payments provider restarted a node”/);
    expect(slack.posted.length).toBe(posted);
    const fact = (await getIncidentTimeline(E, incidentId))!.find((u) => u.event === "fact");
    expect(fact).toMatchObject({ body: "payments provider restarted a node", added_by: `<@${PERSON}>`, added_later: false });
    expect(await slash("fact servers crashed", channelId)).toMatch(/couldn't read a time/);
    expect(await slash("fact 03:00 x", "C_NOT_AN_INCIDENT")).toMatch(/incident channel/i);
  });

  it("the web adds a fact and the incident view lists it", async () => {
    const { incidentId } = await declare("Fact: web");
    const cookie = await webCookie();
    const at = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const res = await SELF.fetch(`https://x/api/incidents/${incidentId}/facts`, {
      method: "POST",
      headers: { Cookie: cookie, "content-type": "application/json" },
      body: JSON.stringify({ occurred_at: at, fact: "Rolled back deploy 4.17" }),
    });
    expect(res.status).toBe(200);
    const bad = await SELF.fetch(`https://x/api/incidents/${incidentId}/facts`, {
      method: "POST",
      headers: { Cookie: cookie, "content-type": "application/json" },
      body: JSON.stringify({ occurred_at: "yesterday", fact: "x" }),
    });
    expect(bad.status).toBe(400);
    const view = (await (await SELF.fetch(`https://x/api/incidents/${incidentId}`, { headers: { Cookie: cookie } })).json()) as any;
    const inc = view.incident ?? view;
    expect(inc.facts).toEqual([expect.objectContaining({ body: "Rolled back deploy 4.17", added_by: `web:${PERSON}` })]);
  });

  it("@mention answers see facts, labelled, and never as the latest update", async () => {
    const { incidentId } = await declare("Fact: answers");
    await postIncidentUpdate(E, incidentId, "Looking at the database");
    await addIncidentFact(E, incidentId, { occurredAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), body: "disk filled up on db-2", actor: `slack:${PERSON}` });
    const ctx = await buildIncidentContext(E, incidentId);
    const text = renderContext(ctx!);
    expect(text).toMatch(/\(fact\) disk filled up on db-2 \(recorded by <@U0FACTUSER1>, added later\)/);
    expect(ctx!.timeline.at(-1)!.body).toContain("Looking at the database");
  });
});
