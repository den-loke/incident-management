import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeSlackEvent, __setRouterSlackClient } from "../src/slack/eventRouter";
import { __setIntentClassifier, FakeIntentClassifier } from "../src/incidents/intent";
import { declareIncident } from "./declareHelper";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { acknowledgeEscalation, escalateToUser, sweepEscalationNudges } from "../src/incidents/escalate";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

const MIN = 60_000;

describe("unanswered escalations (#279)", () => {
  let slack: FakeSlackClient;
  let incidentId: string;
  let channelId: string;

  const mention = (text: string, user = "U_DEN") =>
    ({ type: "event_callback", event: { type: "app_mention", channel: channelId, user, text } }) as Parameters<typeof routeSlackEvent>[0];
  const say = (user: string, text: string) =>
    routeSlackEvent(
      { type: "event_callback", authorizations: [{ user_id: "U_BOT" }], event: { type: "message", channel: channelId, user, text, ts: "1.1" } } as any,
      env as any,
    );
  const join = (user: string) =>
    routeSlackEvent(
      { type: "event_callback", authorizations: [{ user_id: "U_BOT" }], event: { type: "member_joined_channel", channel: channelId, user } } as any,
      env as any,
    );
  const nudges = () => slack.posted.filter((p) => p.channel === channelId && p.text.includes("No sign of"));

  beforeEach(async () => {
    slack = new FakeSlackClient();
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setRouterSlackClient(() => slack);
    __setRolesSlackClient(() => slack);
    __setDashboardSlackClient(() => slack);
    __setIntentClassifier(() => new FakeIntentClassifier());
    ({ incidentId, channelId } = await declareIncident(env as any, "Escalation nudge"));
    await env.DB.prepare("UPDATE incidents SET severity = 'sev1' WHERE id = ?").bind(incidentId).run();
    await env.DB.prepare("INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES ('U_ONCALL279', 'Olive On-call', NULL, 1, 0)").run();
    await env.DB.prepare("INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES ('shift_279', 'U_ONCALL279', ?, ?, 1)")
      .bind(new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() + 7_200_000).toISOString())
      .run();
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setRouterSlackClient(undefined);
    __setRolesSlackClient(undefined);
    __setDashboardSlackClient(undefined);
    __setIntentClassifier(undefined);
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(incidentId).run();
    await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = 'shift_279'").run();
    await env.DB.prepare("DELETE FROM oncall_responders WHERE id = 'U_ONCALL279'").run();
    for (const t of ["incident_roles", "incident_channels", "incident_updates"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(incidentId).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(incidentId).run();
  });

  it("tells the channel once, naming who is on call, when nobody answers", async () => {
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    const t0 = Date.now();
    // SEV1 window is 5 minutes: quiet before it.
    expect((await sweepEscalationNudges(env as any, slack, new Date(t0 + 4 * MIN))).nudged).toBe(0);
    expect((await sweepEscalationNudges(env as any, slack, new Date(t0 + 6 * MIN))).nudged).toBe(1);
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0].text).toContain("<@U_ALICE>");
    expect(nudges()[0].text).toContain("Next on call is <@U_ONCALL279>");
    // Only once.
    expect((await sweepEscalationNudges(env as any, slack, new Date(t0 + 8 * MIN))).nudged).toBe(0);
    expect(nudges()).toHaveLength(1);
  });

  it("an @mention escalation to the incident app or yourself is refused privately, with no nudge later (#335)", async () => {
    slack.bots.add("U_BOT");
    slack.posted.length = 0;
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_BOT> need eyes"), env as any);
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_DEN> me"), env as any);
    expect(slack.posted.filter((p) => p.text.includes("escalated to"))).toEqual([]);
    const told = slack.ephemeral.filter((e) => e.user === "U_DEN").map((e) => e.text);
    expect(told.some((t) => t.includes("is an app, not a person"))).toBe(true);
    expect(told.some((t) => t.includes("is you"))).toBe(true);
    expect((await sweepEscalationNudges(env as any, slack, new Date(Date.now() + 30 * MIN))).nudged).toBe(0);
    // No escalation recorded for a refused one.
    const logged = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_id = ? AND action = 'incident.escalate'").bind(incidentId).first<{ n: number }>();
    expect(logged!.n).toBe(0);
  });

  it("a broadcast in the escalation message pings nobody, in the channel or the DM (#539)", async () => {
    slack.posted.length = 0;
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> <!here> db is on fire"), env as any);
    // The slash command and the modal share this function.
    for (const via of ["slash", "modal"]) {
      await escalateToUser(env as any, slack, {
        incidentId,
        channelId,
        from: "U_DEN",
        target: "U_ALICE",
        reason: ": “<!channel> <!subteam^S0123|@eng> ask <@U_BOB>”",
        via,
      });
    }
    const channelPosts = slack.posted.filter((p) => p.channel === channelId && p.text.includes("escalated to"));
    const dms = slack.posted.filter((p) => p.channel === "U_ALICE");
    expect(channelPosts).toHaveLength(3);
    expect(dms).toHaveLength(3);
    for (const p of [...channelPosts, ...dms]) expect(p.text).not.toContain("<!");
    expect(channelPosts[0].text).toContain("db is on fire");
    // A person named in the message is still a mention.
    expect(channelPosts[1].text).toContain("ask <@U_BOB>");
  });

  it("names the responder after the one who is not answering", async () => {
    await env.DB.prepare("INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES ('U_BACKUP279', 'Bea Backup', NULL, 1, 1)").run();
    try {
      await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ONCALL279> need eyes"), env as any);
      await sweepEscalationNudges(env as any, slack, new Date(Date.now() + 6 * MIN));
      expect(nudges()).toHaveLength(1);
      expect(nudges()[0].text).not.toContain("Next on call is <@U_ONCALL279>");
    } finally {
      await env.DB.prepare("DELETE FROM oncall_responders WHERE id = 'U_BACKUP279'").run();
    }
  });

  it("stays quiet when the escalated person spoke in the channel", async () => {
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    slack.posted.length = 0;
    await say("U_ALICE", "here, looking now");
    expect(slack.posted.filter((p) => p.text.includes("<@U_ALICE> acknowledged"))).toHaveLength(1);
    await say("U_ALICE", "found it");
    expect(slack.posted.filter((p) => p.text.includes("acknowledged"))).toHaveLength(1);
    expect((await sweepEscalationNudges(env as any, slack, new Date(Date.now() + 6 * MIN))).nudged).toBe(0);
  });

  it("stays quiet when the DM failed, and a later arrival is not an acknowledgement", async () => {
    const real = slack.postMessage.bind(slack);
    slack.postMessage = async (channel: string, text: string, threadTs?: string) => {
      if (channel === "U_ALICE") throw new Error("cannot_dm_bot");
      return real(channel, text, threadTs);
    };
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    slack.posted.length = 0;
    const res = await join("U_ALICE");
    expect(res.intent).toBe("catch-up");
    expect(slack.posted.some((p) => p.text.includes("acknowledged"))).toBe(false);
    expect((await sweepEscalationNudges(env as any, slack, new Date(Date.now() + 6 * MIN))).nudged).toBe(0);
  });

  it("an escalated person who joins is acknowledged and still gets the catch-up", async () => {
    // Old enough that the catch-up is not in its quiet period.
    await env.DB.prepare("UPDATE incidents SET created_at = ? WHERE id = ?").bind(new Date(Date.now() - 10 * MIN).toISOString(), incidentId).run();
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    const res = await join("U_ALICE");
    expect(res.intent).toBe("escalation-ack");
    expect(slack.posted.some((p) => p.text.includes("<@U_ALICE> acknowledged"))).toBe(true);
    expect(slack.ephemeral.some((e) => e.user === "U_ALICE" && e.text.includes("Catching you up"))).toBe(true);
  });

  it("escalating someone already in the channel acknowledges at once, with no nudge or second ack (#459)", async () => {
    slack.members.set(channelId, new Set(["U_ALICE"]));
    slack.posted.length = 0;
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    const note = slack.posted.find((p) => p.channel === channelId && p.text.includes("escalated to <@U_ALICE>"));
    expect(note?.text).toContain("<@U_ALICE> is already here.");
    // They still get the DM.
    expect(slack.posted.some((p) => p.channel === "U_ALICE")).toBe(true);
    expect((await sweepEscalationNudges(env as any, slack, new Date(Date.now() + 6 * MIN))).nudged).toBe(0);
    expect(nudges()).toHaveLength(0);
    // Their next message is not a second "acknowledged" line.
    await say("U_ALICE", "on it");
    expect(slack.posted.some((p) => p.text.includes("<@U_ALICE> acknowledged"))).toBe(false);
  });

  it("someone not in the channel is still nudged, and a failed membership lookup changes nothing (#459)", async () => {
    slack.members.set(channelId, new Set(["U_BOB"]));
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    expect(slack.posted.some((p) => p.text.includes("is already here"))).toBe(false);
    slack.isMember = async () => {
      throw new Error("slack conversations.members failed: missing_scope");
    };
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_CAROL> need eyes"), env as any);
    expect(slack.posted.some((p) => p.text.includes("is already here"))).toBe(false);
    expect((await sweepEscalationNudges(env as any, slack, new Date(Date.now() + 6 * MIN))).nudged).toBe(2);
  });

  it("joining or speaking after the resolve is not an acknowledgement (#737)", async () => {
    // Old enough that the catch-up is not in its quiet period.
    await env.DB.prepare("UPDATE incidents SET created_at = ? WHERE id = ?").bind(new Date(Date.now() - 10 * MIN).toISOString(), incidentId).run();
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    const timeline = async () =>
      (await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE '%answered the escalation%'").bind(incidentId).all()).results;
    expect((await join("U_ALICE")).intent).toBe("catch-up");
    await say("U_ALICE", "sorry, only just saw this");
    expect(await acknowledgeEscalation(env as any, slack, incidentId, channelId, "U_ALICE")).toBe(false);
    expect(slack.posted.filter((p) => p.text.includes("acknowledged the escalation"))).toEqual([]);
    expect(await timeline()).toEqual([]);
    const acks = await env.DB.prepare("SELECT 1 FROM audit_log WHERE target_id = ? AND action = 'incident.escalate.ack'").bind(incidentId).all();
    expect(acks.results).toEqual([]);
    // The private catch-up on joining stays.
    expect(slack.ephemeral.some((e) => e.user === "U_ALICE" && e.text.includes("has been resolved"))).toBe(true);
  });

  it("stops watching once the incident is resolved", async () => {
    await routeSlackEvent(mention("<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    expect((await sweepEscalationNudges(env as any, slack, new Date(Date.now() + 6 * MIN))).nudged).toBe(0);
  });
});

describe("unanswered escalations: an unreadable incident names nobody (#418)", () => {
  it("does not fall back to the real rotation when the incident's drill flag can't be read", async () => {
    const slack = new FakeSlackClient();
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setRouterSlackClient(() => slack);
    __setRolesSlackClient(() => slack);
    __setDashboardSlackClient(() => slack);
    __setIntentClassifier(() => new FakeIntentClassifier());
    const { incidentId, channelId } = await declareIncident(env as any, "Escalation nudge unreadable");
    await env.DB.prepare("UPDATE incidents SET severity = 'sev1', is_drill = 1 WHERE id = ?").bind(incidentId).run();
    await env.DB.prepare("INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES ('U_REAL418', 'Real Engineer', NULL, 1, 0)").run();
    await env.DB.prepare("INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES ('shift_418', 'U_REAL418', ?, ?, 1)")
      .bind(new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() + 7_200_000).toISOString())
      .run();
    try {
      await routeSlackEvent(
        { type: "event_callback", event: { type: "app_mention", channel: channelId, user: "U_DEN", text: "<@U_BOT> escalate to <@U_ALICE> need eyes" } } as any,
        env as any,
      );
      // The drill flag read fails (as when a drill is purged mid-sweep or D1
      // hiccups); every other query still works.
      const realDb = env.DB;
      const flakyDb = new Proxy(realDb, {
        get(target, prop) {
          if (prop === "prepare") {
            return (sql: string) => {
              if (/SELECT is_drill FROM incidents WHERE id = \?/.test(sql)) throw new Error("D1 unavailable");
              return target.prepare(sql);
            };
          }
          const v = (target as any)[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const res = await sweepEscalationNudges({ ...(env as any), DB: flakyDb }, slack, new Date(Date.now() + 6 * MIN));
      expect(res.nudged).toBe(1);
      const nudge = slack.posted.find((p) => p.channel === channelId && p.text.includes("No sign of"));
      expect(nudge?.text).not.toContain("U_REAL418");
      expect(nudge?.text).toContain("Try someone else");
    } finally {
      __resetIncidentClientOverrides();
      __setRouterSlackClient(undefined);
      __setRolesSlackClient(undefined);
      __setDashboardSlackClient(undefined);
      __setIntentClassifier(undefined);
      await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(incidentId).run();
      await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = 'shift_418'").run();
      await env.DB.prepare("DELETE FROM oncall_responders WHERE id = 'U_REAL418'").run();
      for (const t of ["incident_roles", "incident_channels", "incident_updates"]) {
        await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(incidentId).run();
      }
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(incidentId).run();
    }
  });
});
