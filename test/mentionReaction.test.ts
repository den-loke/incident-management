import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeSlackEvent, __setRouterSlackClient, WORKING_REACTION } from "../src/slack/eventRouter";
import { __setIntentClassifier, FakeIntentClassifier } from "../src/incidents/intent";
import { __setIncidentAnswerer, FakeIncidentAnswerer } from "../src/incidents/answerer";
import { declareIncident } from "../src/incidents/commands";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setControlsSlackClient } from "../src/incidents/controls";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

// An @mention gets :eyes: while the bot works on it, removed once handling ends (#456).
describe("@mention working reaction (#456)", () => {
  let slack: FakeSlackClient;
  beforeEach(() => {
    slack = new FakeSlackClient();
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setRouterSlackClient(() => slack);
    __setJointResolveSlackClient(() => slack);
    __setStakeholderSlackClient(() => slack);
    __setRolesSlackClient(() => slack);
    __setControlsSlackClient(() => slack);
    __setIntentClassifier(() => new FakeIntentClassifier());
    __setIncidentAnswerer(() => new FakeIncidentAnswerer());
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setRouterSlackClient(undefined);
    __setJointResolveSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    __setRolesSlackClient(undefined);
    __setControlsSlackClient(undefined);
    __setIntentClassifier(undefined);
    __setIncidentAnswerer(undefined);
    for (const t of ["incident_resolution_requests", "incident_updates", "incident_roles", "incident_channels", "incidents"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  function mention(channel: string, text: string, ts = "1700000000.000100", extra: Record<string, unknown> = {}) {
    return {
      type: "event_callback",
      api_app_id: "A_OURS",
      authorizations: [{ user_id: "U_BOT", is_bot: true }],
      event: { type: "app_mention", channel, user: "U_DEN", text, ts, ...extra },
    } as Parameters<typeof routeSlackEvent>[0];
  }

  /** The add/remove calls for :eyes: on one message, in order. */
  function eyesOps(ts: string) {
    return slack.reactionLog.filter((r) => r.ts === ts && r.emoji === WORKING_REACTION).map((r) => r.op);
  }

  it("adds :eyes: before answering and removes it after the reply", async () => {
    const { channelId } = await declareIncident(env as any, "MR answer");
    let eyesWhileAnswering = false;
    __setIncidentAnswerer(() => ({
      answer: async () => {
        eyesWhileAnswering = slack.reactions.some((r) => r.ts === "1.1" && r.emoji === "eyes");
        return "Investigating.";
      },
    }) as any);
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> what is going on?", "1.1"), env as any);
    expect(res).toMatchObject({ action: "answered", intent: "answer" });
    expect(eyesWhileAnswering).toBe(true);
    expect(eyesOps("1.1")).toEqual(["add", "remove"]);
    expect(slack.reactions.some((r) => r.ts === "1.1")).toBe(false);
    expect(slack.reactionLog.find((r) => r.ts === "1.1")?.channel).toBe(channelId);
  });

  it("removes :eyes: after a command is applied", async () => {
    const { channelId } = await declareIncident(env as any, "MR command");
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> set status to identified", "1.2"), env as any);
    expect(res.action).toBe("mention-actioned");
    expect(eyesOps("1.2")).toEqual(["add", "remove"]);
  });

  it("removes :eyes: when the mention is refused with an error reply", async () => {
    const { channelId } = await declareIncident(env as any, "MR refused");
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> set severity to sev7", "1.3"), env as any);
    expect(res.intent).toBe("invalid-severity");
    expect(eyesOps("1.3")).toEqual(["add", "remove"]);
  });

  it("removes :eyes: when handling throws", async () => {
    const { channelId } = await declareIncident(env as any, "MR throws");
    __setIntentClassifier(() => ({ classify: async () => { throw new Error("boom"); } }) as any);
    await expect(routeSlackEvent(mention(channelId, "<@U_BOT> do the thing", "1.4"), env as any)).rejects.toThrow("boom");
    expect(eyesOps("1.4")).toEqual(["add", "remove"]);
  });

  it("covers mentions outside incident channels and the declare path", async () => {
    await routeSlackEvent(mention("C_NOT_INCIDENT", "<@U_BOT> hello?", "1.5"), env as any);
    expect(eyesOps("1.5")).toEqual(["add", "remove"]);
    const res = await routeSlackEvent(mention("C_DECLARE", "<@U_BOT> declare MR checkout errors", "1.6"), env as any);
    expect(res.action).toBe("declared");
    expect(eyesOps("1.6")).toEqual(["add", "remove"]);
  });

  it("a reaction API failure doesn't stop the reply", async () => {
    const { channelId } = await declareIncident(env as any, "MR flaky reactions");
    slack.addReaction = async () => { throw new Error("missing_scope"); };
    slack.removeReaction = async () => { throw new Error("message_not_found"); };
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> what is going on?", "1.7"), env as any);
    expect(res).toMatchObject({ action: "answered", intent: "answer" });
    expect(slack.posted.some((m: any) => m.channel === channelId && m.text.startsWith("<@U_DEN>"))).toBe(true);
  });

  it("ignored mentions (our own bot's echo, plain messages) get no reaction", async () => {
    const { channelId } = await declareIncident(env as any, "MR ignored");
    await routeSlackEvent(
      mention(channelId, "<@U_BOT> echo", "1.8", { bot_id: "B_OURS", app_id: "A_OURS" }),
      env as any,
    );
    await routeSlackEvent(
      { type: "event_callback", event: { type: "message", channel: channelId, user: "U_DEN", text: "just chat", ts: "1.9" } } as any,
      env as any,
    );
    expect(slack.reactionLog.filter((r) => r.emoji === WORKING_REACTION)).toEqual([]);
  });
});
