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
import { getIncidentTimeline, statusAt } from "../src/incidents/read";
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
  it("reads a time given in UTC, an offset from it or the team's own zone (#721)", () => {
    const fact = (at: string, body: string) => ({ occurredAt: at, body });
    expect(splitWhenAndFact("09:15 UTC api errors began", now, MEL)).toEqual(fact("2026-12-23T09:15:00.000Z", "api errors began"));
    expect(splitWhenAndFact("2026-12-22 22:15 UTC db failover", now, MEL)).toEqual(fact("2026-12-22T22:15:00.000Z", "db failover"));
    for (const t of ["09:15Z", "09:15utc:", "9:15am GMT", "9:15 am (UTC)", "20:15 UTC+11", "20:15 GMT+11:00 -", "05:45 UTC-3:30", "20:15 AEDT", "8:15pm aedt,"]) {
      expect(splitWhenAndFact(`${t} api errors began`, now, MEL), t).toEqual(fact("2026-12-23T09:15:00.000Z", "api errors began"));
    }
    // Still ahead in UTC today, so it was yesterday.
    expect(parseFactTime("22:00 UTC", now, MEL)).toBe("2026-12-22T22:00:00.000Z");
    expect(splitWhenAndFact("9am EST vendor deploy", now, "America/New_York")).toEqual(fact("2026-12-23T14:00:00.000Z", "vendor deploy"));
  });
  it("refuses a zone it can't be sure of instead of saving the team's time (#721)", () => {
    for (const t of ["9:15am PST", "09:15 pst:", "09:15 AEST", "09:15 ET", "09:15 +05:30", "09:15 UTC +11", "09:15 UTC+99", "2026-12-22 22:15 CET", "09:15 (IST)"]) {
      expect(splitWhenAndFact(`${t} vendor deploy`, now, MEL), t).toBeNull();
    }
    expect(splitWhenAndFact("09:15 UTC", now, MEL)).toBeNull(); // a time and no fact
  });
  it("keeps ordinary words after the time in the fact", () => {
    for (const body of ["est. 500 users affected", "et al", "api errors", "db down", "+500 errors a minute", "PSTN lines dropped"]) {
      expect(splitWhenAndFact(`03:00 ${body}`, now, MEL), body).toEqual({ occurredAt: "2026-12-23T16:00:00.000Z", body });
    }
    expect(splitWhenAndFact("03:00: UTC clock drifted", now, MEL)?.body).toBe("UTC clock drifted");
    expect(splitWhenAndFact("now UTC clock drifted", now, MEL)?.body).toBe("UTC clock drifted");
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

  it("MCP refuses a time without a zone, a future time and an empty fact", async () => {
    const { incidentId } = await declare("Fact: refusals");
    expect((await mcp("add_timeline_fact", { incident_id: incidentId, occurred_at: "2026-12-23 03:00", fact: "x" })).isError).toBe(true);
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    expect((await mcp("add_timeline_fact", { incident_id: incidentId, occurred_at: future, fact: "x" })).content[0].text).toMatch(/future/);
    expect((await mcp("add_timeline_fact", { incident_id: incidentId, occurred_at: new Date().toISOString(), fact: "  " })).isError).toBe(true);
    expect((await mcp("add_timeline_fact", { incident_id: "INC-nope", occurred_at: new Date().toISOString(), fact: "x" })).isError).toBe(true);
    expect((await getIncidentTimeline(E, incidentId))!.some((u) => u.event === "fact")).toBe(false);
  });

  it("defuses live mentions and hidden link labels in a fact, like an update (#707)", async () => {
    const { incidentId } = await declare("Fact: defuse markup");
    const r = await addIncidentFact(E, incidentId, {
      occurredAt: new Date().toISOString(),
      body: "Told <@U0ABCDEF1> and <!channel>, see <https://example.com/real|https://status.example.org>",
      actor: "web:U1",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.fact.body).not.toContain("<@");
    expect(r.fact.body).not.toContain("<!channel>");
    expect(r.fact.body).not.toContain("<https://");
    expect(r.fact.body).toContain("https://example.com/real");
  });

  it("checks the 500 character limit on the text as typed (#707)", async () => {
    const { incidentId } = await declare("Fact: limit as typed");
    const ok = await addIncidentFact(E, incidentId, { occurredAt: new Date().toISOString(), body: "<!channel> ".repeat(45), actor: "web:U1" });
    expect(ok.ok).toBe(true);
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
    expect(await slash("fact 9:15am PST vendor deploy", channelId)).toMatch(/couldn't read a time[\s\S]*Add UTC/); // #721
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

describe("statusAt (#702)", () => {
  const u = (status: string, created_at: string) => ({ status, created_at }) as never;
  const updates = [u("identified", "2026-12-27T10:00:00.000Z"), u("monitoring", "2026-12-27T11:00:00.000Z"), u("resolved", "2026-12-27T12:00:00.000Z")];
  it("is investigating before the first status change", () => {
    expect(statusAt(updates, "2026-12-27T09:00:00.000Z")).toBe("investigating");
  });
  it("is the latest update at or before the time", () => {
    expect(statusAt(updates, "2026-12-27T10:30:00.000Z")).toBe("identified");
    expect(statusAt(updates, "2026-12-27T11:00:00.000Z")).toBe("monitoring");
    expect(statusAt(updates, "2026-12-27T13:00:00.000Z")).toBe("resolved");
  });
});
