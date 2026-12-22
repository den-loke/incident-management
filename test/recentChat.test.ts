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
    expect(prompt).toContain("lead with the official status and latest update, then");
  });

  it("an answer still works when there is no chat, and says so in the context", async () => {
    const { incidentId, channelId } = await declare("recent chat empty");
    let seen: IncidentContext | undefined;
    __setIncidentAnswerer(() => ({ answer: async (_q, ctx) => { seen = ctx; return "ok"; } }));
    await answerMention(E, incidentId, "what's the latest?", { channelId });
    expect(seen?.chat?.lines).toEqual([]);
    expect(renderContext(seen!)).toContain("(nothing recent)");
  });
});
