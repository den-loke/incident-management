import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { declareIncident } from "../src/incidents/commands";
import { CHAT_LIMIT, loadRecentChat, __setRecentChatSlackClient } from "../src/incidents/recentChat";
import {
  answerMention,
  answerSystemPrompt,
  renderContext,
  __setIncidentAnswerer,
  type IncidentAnswerer,
  type IncidentContext,
} from "../src/incidents/answerer";
import { toSlackMessage, type SlackClient } from "../src/clients/slack";
import type { Env } from "../src/env";
import { routeSlackEvent, __setRouterSlackClient } from "../src/slack/eventRouter";
import { __setIntentClassifier, FakeIntentClassifier } from "../src/incidents/intent";

// The @mention answerer sees recent channel chat (#554).
const E = env as unknown as Env;
const PERSON = "U0CHATTER01";
const ASKER = "U0CHATASK01";
const created: string[] = [];
let slack: FakeSlackClient;

beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setStakeholderSlackClient(() => slack);
  __setRecentChatSlackClient(() => slack);
});
afterEach(async () => {
  __resetIncidentClientOverrides();
  __setStakeholderSlackClient(undefined);
  __setRecentChatSlackClient(undefined);
  __setIncidentAnswerer(undefined);
  for (const id of created.splice(0)) {
    for (const t of ["incident_updates", "incident_roles", "incident_channels", "incident_messages"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
});

async function declare(name: string) {
  const r = await declareIncident(E, name);
  created.push(r.incidentId);
  return r;
}

describe("recent channel chat for the answerer (#554)", () => {
  it("reads the channel live: people only, newest last, without the question being answered", async () => {
    const { incidentId, channelId } = await declare("recent chat live");
    slack.seedMessage(channelId, PERSON, "Looks like this just needed a restart - all good now");
    const msgs = slack.channels.get(channelId)!;
    msgs.push({ user: PERSON, text: "joined", ts: "1800000000.000001", subtype: "channel_join" });
    msgs.push({ user: "B0OTHERBOT", text: "deploy finished", ts: "1800000000.000002", bot: true });
    slack.seedMessage(channelId, ASKER, "<@UBOT> what's the latest?");
    const questionTs = slack.channels.get(channelId)!.at(-1)!.ts;

    const chat = await loadRecentChat(E, incidentId, { channelId, excludeTs: questionTs });
    expect(chat.source).toBe("slack");
    expect(chat.lines.map((l) => l.text)).toEqual(["Looks like this just needed a restart - all good now"]);
    expect(chat.lines[0].user).toBe(PERSON);
    expect(chat.lines[0].at).toMatch(/^\d{4}-\d\d-\d\dT/);
    // The bot's own posts (the declare banner etc.) are never chat.
    expect(chat.lines.some((l) => l.text.includes(":rotating_light:"))).toBe(false);
  });

  it("tells bot posts from people's posts the way Slack's history marks them", () => {
    // Our bot (bot token): the author is the bot profile's own user.
    expect(toSlackMessage({ user: "U0BOT", ts: "1", text: "x", bot_id: "B1", bot_profile: { user_id: "U0BOT" } }).bot).toBe(true);
    // A person posting through an app with their own user token: still a person.
    expect(toSlackMessage({ user: "U0PERSON", ts: "2", text: "y", bot_id: "B2", bot_profile: {} }).bot).toBeUndefined();
    // A person typing in Slack, a legacy bot_message, and a userless message.
    expect(toSlackMessage({ user: "U0PERSON", ts: "3", text: "z" }).bot).toBeUndefined();
    expect(toSlackMessage({ ts: "4", text: "w", subtype: "bot_message", bot_id: "B3" }).bot).toBe(true);
    expect(toSlackMessage({ ts: "5", text: "v" }).bot).toBe(true);
    expect(toSlackMessage({ user: "U0PERSON", ts: "6", text: "j", subtype: "channel_join" }).subtype).toBe("channel_join");
  });

  it("includes replies in recent threads and in the question's thread, labelled, without duplicates (#561)", async () => {
    const { incidentId, channelId } = await declare("recent chat threads");
    // Someone asked the bot earlier; the answer and a person's reply went in that thread.
    slack.seedMessage(channelId, ASKER, "<@UBOT> whats the latest?");
    const firstQ = slack.channels.get(channelId)!.at(-1)!.ts;
    await slack.postMessage(channelId, "Status is investigating.", firstQ);
    slack.seedReply(channelId, firstQ, PERSON, "the restart didnt fix it, checkout still failing");
    // The same reply also arrived as an event and was stored: it must appear once.
    await env.DB.prepare("INSERT INTO incident_messages (id, incident_id, kind, slack_user_id, text, ts) VALUES (?, ?, 'human', ?, ?, ?)")
      .bind(`im_${incidentId}_dup`, incidentId, PERSON, "the restart didnt fix it, checkout still failing", new Date().toISOString()).run();
    // The new question is top-level; its stored copy must not count as chat either.
    slack.seedMessage(channelId, ASKER, "<@UBOT> whats the latest now?");
    const q = slack.channels.get(channelId)!.at(-1)!.ts;
    await env.DB.prepare("INSERT INTO incident_messages (id, incident_id, kind, slack_user_id, text, ts) VALUES (?, ?, 'human', ?, ?, ?)")
      .bind(`im_${incidentId}_q`, incidentId, ASKER, "<@UBOT> whats the latest now?", new Date().toISOString()).run();

    const chat = await loadRecentChat(E, incidentId, { channelId, excludeTs: q, excludeText: "<@UBOT> whats the latest now?" });
    const reply = chat.lines.filter((l) => l.text === "the restart didnt fix it, checkout still failing");
    expect(reply).toHaveLength(1);
    expect(reply[0].inThread).toBe(true);
    expect(chat.lines.some((l) => l.text.includes("whats the latest now"))).toBe(false);
    expect(chat.lines.some((l) => l.text === "Status is investigating.")).toBe(false); // the bot's answer

    // Asked inside a thread that isn't among the recent ones: that thread is read too.
    const old = slack.seedReply(channelId, "1600000000.000001", PERSON, "rolled back in the old thread");
    expect(old).toBeTruthy();
    const inThread = await loadRecentChat(E, incidentId, { channelId, threadTs: "1600000000.000001" });
    expect(inThread.lines.find((l) => l.text === "rolled back in the old thread")?.inThread).toBe(true);
  });

  it("finds the channel itself, keeps the last 30, caps each message, and defuses broadcasts", async () => {
    const { incidentId, channelId } = await declare("recent chat caps");
    for (let i = 1; i <= CHAT_LIMIT + 5; i++) slack.seedMessage(channelId, PERSON, `note ${i}`);
    slack.seedMessage(channelId, PERSON, `<!channel> ${"x".repeat(900)}`);
    const chat = await loadRecentChat(E, incidentId);
    expect(chat.lines.length).toBe(CHAT_LIMIT);
    expect(chat.lines[0].text).toBe("note 7");
    const last = chat.lines.at(-1)!.text;
    expect(last.length).toBeLessThanOrEqual(500);
    expect(last).not.toContain("<!channel>");
  });

  it("falls back to the stored transcript when Slack can't be read", async () => {
    const { incidentId, channelId } = await declare("recent chat fallback");
    const broken = { history: async () => { throw new Error("ratelimited"); } } as unknown as SlackClient;
    __setRecentChatSlackClient(() => broken);
    await env.DB.prepare(
      "INSERT INTO incident_messages (id, incident_id, kind, slack_user_id, text, ts) VALUES (?, ?, 'human', ?, ?, ?), (?, ?, 'bot', NULL, ?, ?)",
    ).bind(`im_${incidentId}_1`, incidentId, PERSON, "rolled back the deploy", "1", `im_${incidentId}_2`, incidentId, "bot says hi", "2").run();
    const chat = await loadRecentChat(E, incidentId, { channelId });
    expect(chat.source).toBe("stored");
    expect(chat.lines.map((l) => l.text)).toEqual(["rolled back the deploy"]);
  });

  it("the answerer gets the chat, labelled as unverified discussion, and is told to attribute it", async () => {
    const { incidentId, channelId } = await declare("recent chat answer");
    slack.seedMessage(channelId, PERSON, "Looks like this just needed a restart - all good now");
    slack.seedMessage(channelId, ASKER, "<@UBOT> whats the latest?");
    const questionTs = slack.channels.get(channelId)!.at(-1)!.ts;
    let seen: IncidentContext | undefined;
    const capture: IncidentAnswerer = { answer: async (_q, ctx) => { seen = ctx; return "ok"; } };
    __setIncidentAnswerer(() => capture);

    await answerMention(E, incidentId, "whats the latest?", { channelId, questionTs });
    expect(seen?.chat?.lines.map((l) => l.text)).toEqual(["Looks like this just needed a restart - all good now"]);
    const rendered = renderContext(seen!);
    expect(rendered).toContain("Recent channel chat");
    expect(rendered).toContain(`<@${PERSON}>: Looks like this just needed a restart - all good now`);
    expect(rendered).not.toContain("whats the latest?");
    const prompt = answerSystemPrompt(seen!);
    expect(prompt).toContain("attribute it");
    expect(prompt).toContain("give the official status, then what has changed since the latest update");
  });

  it("chat since the latest update is set apart, and the prompt says to lead with what changed (#559)", async () => {
    const { incidentId, channelId } = await declare("recent chat since update");
    let seen: IncidentContext | undefined;
    __setIncidentAnswerer(() => ({ answer: async (_q, ctx) => { seen = ctx; return "ok"; } }));
    await answerMention(E, incidentId, "whats the latest?", { channelId });
    const ctx = seen!;
    const latestAt = new Date(Date.now() - 10 * 60_000).toISOString();
    ctx.timeline = [{ at: latestAt, status: "investigating", body: "Checkout appears to be working again after a restart." }];
    const after = new Date(Date.parse(latestAt) + 60_000).toISOString();
    const before = new Date(Date.parse(latestAt) - 60_000).toISOString();
    ctx.chat = {
      source: "slack",
      lines: [
        { at: before, user: PERSON, text: "Looks like this just needed a restart - all good now" },
        { at: after, user: PERSON, text: "restart didnt fix it" },
      ],
    };
    const rendered = renderContext(ctx);
    const since = rendered.slice(rendered.indexOf("Channel chat SINCE the latest timeline update"));
    expect(since.indexOf("restart didnt fix it")).toBeGreaterThan(0);
    expect(since.indexOf("restart didnt fix it")).toBeLessThan(since.indexOf("Earlier channel chat"));
    expect(since.indexOf("all good now")).toBeGreaterThan(since.indexOf("Earlier channel chat"));
    const prompt = answerSystemPrompt(ctx);
    expect(prompt).toContain("always factor it in");
    expect(prompt).toContain("Never repeat an older claim as current when newer chat contradicts it");
  });

  it("an @mention answer is posted in the thread and kept in the incident transcript (#559)", async () => {
    const { incidentId, channelId } = await declare("recent chat answer recorded");
    __setRouterSlackClient(() => slack);
    __setIntentClassifier(() => new FakeIntentClassifier());
    __setIncidentAnswerer(() => ({ answer: async () => "Status is investigating; since the last update someone said the restart didn't fix it." }));
    try {
      const out = await routeSlackEvent(
        { type: "event_callback", event: { type: "app_mention", channel: channelId, user: ASKER, text: "<@UBOT> whats the latest?", ts: "1800000001.000100" } } as never,
        E,
      );
      expect(out.action).toBe("answered");
      const posted = slack.posted.find((p) => p.channel === channelId && p.threadTs === "1800000001.000100");
      expect(posted?.text).toContain("restart didn't fix it");
      const row = await env.DB.prepare("SELECT kind, text FROM incident_messages WHERE incident_id = ? AND kind = 'bot' AND text LIKE '%restart didn''t fix it%'")
        .bind(incidentId).first<{ kind: string; text: string }>();
      expect(row?.text).toBe(posted?.text);
    } finally {
      __setRouterSlackClient(undefined);
      __setIntentClassifier(undefined);
    }
  });

  it("an answer still works when there is no chat, and the empty section is left out (#586)", async () => {
    const { incidentId, channelId } = await declare("recent chat empty");
    let seen: IncidentContext | undefined;
    __setIncidentAnswerer(() => ({ answer: async (_q, ctx) => { seen = ctx; return "ok"; } }));
    await answerMention(E, incidentId, "what's the latest?", { channelId });
    expect(seen?.chat?.lines).toEqual([]);
    const text = renderContext(seen!);
    expect(text).not.toMatch(/channel chat|nothing recent|nothing since/i);
  });

  it("with chat only before the latest update, the SINCE section is left out; with newer chat it leads (#586)", () => {
    const base = {
      incidentId: "INC-1", name: "x", status: "investigating", severity: "SEV3 · Minor", routingPath: "internal",
      createdAt: "2026-12-23T00:00:00.000Z", resolvedAt: null, onCall: null, roles: [],
      durations: { time_to_identify_seconds: null, time_to_resolve_seconds: null, total_seconds: null },
      timeline: [{ at: "2026-12-23T01:00:00.000Z", status: "investigating", body: "restart fixed it" }],
      postmortem: null, timeZone: "UTC",
    } as unknown as IncidentContext;
    const older = renderContext({ ...base, chat: { source: "slack", lines: [{ at: "2026-12-23T00:30:00.000Z", user: "U1", text: "restarting" }] } });
    expect(older).not.toContain("SINCE the latest timeline update");
    expect(older).toContain("Earlier channel chat");
    expect(older).toContain("restarting");
    const newer = renderContext({ ...base, chat: { source: "slack", lines: [{ at: "2026-12-23T02:00:00.000Z", user: "U1", text: "restart didnt fix it" }] } });
    expect(newer).toContain("SINCE the latest timeline update");
    expect(newer).toContain("restart didnt fix it");
    expect(newer).not.toContain("Earlier channel chat");
    // The prompt tells the model not to remark on missing context.
    expect(answerSystemPrompt(base)).toContain("never remark on what the context does not include");
  });
});
