import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeSlackEvent, __setRouterSlackClient } from "../src/router";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setDeclareSlackClient, declareIncident, postIncidentUpdate } from "../src/incidents/commands";
import { __setRolesSlackClient, claimRole } from "../src/roles/service";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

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

  it("tells a late joiner where things stand, privately", async () => {
    const { incidentId, channelId } = await incident(10 * 60_000);
    await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_ENG");
    await postIncidentUpdate(env as any, incidentId, "Rolled back the bad deploy", "identified", { by: "<@U_ENG>" });
    const res = await join(channelId, "U_LATE");
    expect(res.action).toBe("answered");
    const e = slack.ephemeral.filter((x) => x.channel === channelId && x.user === "U_LATE");
    expect(e).toHaveLength(1);
    expect(e[0].text).toContain("Catch up incident");
    expect(e[0].text).toContain("<@U_ENG>");
    expect(e[0].text).toContain("Customer Support Lead: unclaimed");
    expect(e[0].text).toContain("Rolled back the bad deploy");
    expect(e[0].text).toMatch(/open for 10 min/);
  });

  it("stays quiet for the bot, the initial invites and unmapped channels", async () => {
    const early = await incident(5_000);
    expect((await join(early.channelId, "U_FIRST")).action).toBe("ignored");
    const old = await incident(10 * 60_000);
    expect((await join(old.channelId, "U_BOT")).action).toBe("ignored");
    expect((await join("C_NOT_AN_INCIDENT", "U_LATE")).action).toBe("ignored");
    expect(slack.ephemeral).toHaveLength(0);
  });

  it("gives a short note on a resolved incident", async () => {
    const { incidentId, channelId } = await incident(10 * 60_000);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), incidentId).run();
    await join(channelId, "U_LATE");
    expect(slack.ephemeral.at(-1)?.text).toContain("has been resolved");
  });
});
