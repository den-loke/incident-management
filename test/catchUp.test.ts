import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeSlackEvent, __setRouterSlackClient } from "../src/router";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setDeclareSlackClient, declareIncident, postIncidentUpdate } from "../src/incidents/commands";
import { __setRolesSlackClient, claimRole } from "../src/roles/service";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { CATCH_UP_REUSE_MS, FakeCatchUpWriter, __setCatchUpWriter, renderCatchUpInput } from "../src/incidents/catchUp";
import { recordIncidentMessage } from "../src/incidents/messages";
import { D1Db } from "../src/status/d1";

// Late-joiner catch-up (#266).
describe("member_joined_channel catch-up", () => {
  let slack: FakeSlackClient;
  const ids: string[] = [];
  beforeEach(() => {
    slack = new FakeSlackClient(false);
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setDeclareSlackClient(() => slack);
    __setRolesSlackClient(() => slack);
    __setStakeholderSlackClient(() => slack);
    __setRouterSlackClient(() => slack);
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setCatchUpWriter(undefined);
    __setDeclareSlackClient(undefined);
    __setRolesSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    __setRouterSlackClient(undefined);
    for (const id of ids.splice(0)) {
      for (const t of ["incident_updates", "incident_roles", "incident_channels", "incident_messages"]) {
        await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
      }
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });

  const join = (channel: string, user: string, authorizations: { user_id: string }[] = [{ user_id: "U_BOT" }]) =>
    routeSlackEvent({ type: "event_callback", authorizations, event: { type: "member_joined_channel", channel, user } } as any, env as any);

  async function incident(ageMs: number) {
    const r = await declareIncident(env as any, "Catch up incident");
    ids.push(r.incidentId);
    await env.DB.prepare("UPDATE incidents SET created_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - ageMs).toISOString(), r.incidentId).run();
    return r;
  }

  const inChannel = (channelId: string) => slack.posted.filter((p) => p.channel === channelId && p.text.includes("Welcome"));

  it("posts an AI catch-up in the channel for a late joiner", async () => {
    const writer = new FakeCatchUpWriter("• Checkout is failing for AU venues.\n• <@U_ENG> rolled back the deploy.");
    __setCatchUpWriter(() => writer);
    const { incidentId, channelId } = await incident(10 * 60_000);
    await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_ENG");
    await postIncidentUpdate(env as any, incidentId, "Rolled back the bad deploy", "identified", { by: "<@U_ENG>" });
    await recordIncidentMessage(new D1Db(env.DB), incidentId, { kind: "human", slackUserId: "U_ENG", text: "error rate is dropping" });
    const res = await join(channelId, "U_LATE");
    expect(res.action).toBe("answered");
    const posts = inChannel(channelId);
    expect(posts).toHaveLength(1);
    expect(posts[0].threadTs).toBeUndefined();
    expect(posts[0].text).toContain("<@U_LATE>. Catching you up on *" + incidentId);
    expect(posts[0].text).toContain("Checkout is failing for AU venues");
    expect(posts[0].text).toContain("AI summary");
    expect(slack.ephemeral).toHaveLength(0);
    // The model read the record and what people said in the channel.
    expect(writer.calls).toHaveLength(1);
    const prompt = renderCatchUpInput(writer.calls[0]);
    expect(prompt).toContain("Rolled back the bad deploy");
    expect(prompt).toContain("<@U_ENG>: error rate is dropping");
    expect(prompt).toContain("Engineering Lead: <@U_ENG>");
  });

  it("falls back to the plain status lines when the model gives nothing", async () => {
    __setCatchUpWriter(() => new FakeCatchUpWriter(null));
    const { incidentId, channelId } = await incident(10 * 60_000);
    await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_ENG");
    await postIncidentUpdate(env as any, incidentId, "Rolled back the bad deploy", "identified", { by: "<@U_ENG>" });
    await join(channelId, "U_LATE");
    const [post] = inChannel(channelId);
    expect(post.text).toContain("<@U_ENG>");
    expect(post.text).toContain("Customer Support Lead: unclaimed");
    expect(post.text).toContain("Rolled back the bad deploy");
    expect(post.text).toMatch(/open for 10 min/);
    expect(post.text).not.toContain("AI summary");
  });

  it("defuses broadcast mentions in what the model wrote", async () => {
    __setCatchUpWriter(() => new FakeCatchUpWriter("• <!channel> everything is down <!here>"));
    const { channelId } = await incident(10 * 60_000);
    await join(channelId, "U_LATE");
    const [post] = inChannel(channelId);
    expect(post.text).not.toContain("<!channel>");
    expect(post.text).not.toContain("<!here>");
  });

  it("points the next joiner at a recent catch-up instead of writing another", async () => {
    const writer = new FakeCatchUpWriter();
    __setCatchUpWriter(() => writer);
    const { incidentId, channelId } = await incident(20 * 60_000);
    await join(channelId, "U_ONE");
    await join(channelId, "U_TWO");
    expect(writer.calls).toHaveLength(1);
    const posts = inChannel(channelId);
    expect(posts).toHaveLength(2);
    expect(posts[1].text).toContain("<@U_TWO>");
    expect(posts[1].text).toContain("still current");
    expect(posts[1].threadTs).toBe(posts[0].ts);
    // A new update makes the old catch-up stale: the next joiner gets a fresh one.
    await postIncidentUpdate(env as any, incidentId, "Fix deployed", "monitoring", { by: "<@U_ENG>" });
    await env.DB.prepare("UPDATE incidents SET latest_update_at = ? WHERE id = ?").bind(new Date(Date.now() + 1000).toISOString(), incidentId).run();
    await join(channelId, "U_THREE");
    expect(writer.calls).toHaveLength(2);
    // And so does one who joins after the reuse window.
    await env.DB.prepare("UPDATE incidents SET latest_update_at = NULL, last_catch_up_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - CATCH_UP_REUSE_MS - 1000).toISOString(), incidentId).run();
    await join(channelId, "U_FOUR");
    expect(writer.calls).toHaveLength(3);
  });

  it("stays quiet for the bot, joins in the first five minutes and unmapped channels", async () => {
    const early = await incident(4 * 60_000);
    expect((await join(early.channelId, "U_FIRST")).action).toBe("ignored");
    const old = await incident(10 * 60_000);
    expect((await join(old.channelId, "U_BOT")).action).toBe("ignored");
    expect((await join("C_NOT_AN_INCIDENT", "U_LATE")).action).toBe("ignored");
    expect(slack.ephemeral).toHaveLength(0);
    expect(slack.posted.filter((p) => p.text.includes("Welcome"))).toHaveLength(0);
  });

  it("gives a short private note on a resolved incident", async () => {
    const { incidentId, channelId } = await incident(10 * 60_000);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), incidentId).run();
    await join(channelId, "U_LATE");
    expect(slack.ephemeral.at(-1)?.text).toContain("has been resolved");
    expect(inChannel(channelId)).toHaveLength(0);
  });
});
