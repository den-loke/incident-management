import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyReaction, closePendingSuggestions } from "../src/incidents/suggestions";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { __setPostmortemSummarizer } from "../src/postmortem/service";
import { __setDeclareSlackClient, declareIncident, resolveIncident } from "../src/incidents/commands";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { suggestPostmortemPublish } from "../src/postmortem/suggest";
import { PostmortemStore } from "../src/postmortem/store";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { D1Db } from "../src/status/d1";

// Unique ids for the no-DO cases (shared D1; clean only our own rows).
const LONE = "inc_pmsug_lone";
const created: string[] = [];
let slack: FakeSlackClient;

async function clean() {
  for (const id of [LONE, ...created]) {
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)").bind(id).run();
    await env.DB.prepare("DELETE FROM postmortems WHERE incident_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incident_roles WHERE incident_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
  created.length = 0;
}

async function publishSuggestions(incidentId: string) {
  const r = await env.DB.prepare(
    "SELECT channel, ts, status, decided_by FROM incident_suggestions WHERE incident_id = ? AND kind = 'publish_postmortem'",
  ).bind(incidentId).all<{ channel: string; ts: string; status: string; decided_by: string | null }>();
  return r.results;
}

async function pmStatus(incidentId: string) {
  return env.DB.prepare("SELECT status, published_at FROM postmortems WHERE incident_id = ?")
    .bind(incidentId).first<{ status: string; published_at: string | null }>();
}

/** Declare and resolve a real incident; returns its id. */
async function declareAndResolve(name: string): Promise<string> {
  const { incidentId } = await declareIncident(env as any, name);
  created.push(incidentId);
  await resolveIncident(env as any, incidentId, "fixed");
  return incidentId;
}

describe("post-mortem publish suggestion (✅/❌ producer)", () => {
  beforeEach(async () => {
    slack = new FakeSlackClient(false);
    __setIncidentClientOverrides({ slack: () => new FakeSlackClient(false), summarizer: () => new FakeSummarizer() });
    __setJointResolveSlackClient(() => new FakeSlackClient(false));
    __setDashboardSlackClient(() => new FakeSlackClient(false));
    __setDeclareSlackClient(() => slack);
    __setPostmortemSummarizer(() => new FakeSummarizer());
    await clean();
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setJointResolveSlackClient(undefined);
    __setDashboardSlackClient(undefined);
    __setDeclareSlackClient(undefined);
    __setPostmortemSummarizer(undefined);
    await clean();
  });

  it("resolve posts one tracked suggestion in the incident channel and seeds ✅/❌", async () => {
    const incidentId = await declareAndResolve("PM suggest posts");
    const rows = await publishSuggestions(incidentId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");

    const msg = slack.posted.find((p) => p.ts === rows[0].ts);
    expect(msg?.channel).toBe(rows[0].channel);
    expect(msg?.text).toContain(incidentId);
    expect(msg?.text).toContain("React ✅ to publish");
    const seeded = slack.reactions.filter((r) => r.ts === rows[0].ts).map((r) => r.emoji);
    expect(seeded).toEqual(["white_check_mark", "x"]);
    expect((await pmStatus(incidentId))?.status).toBe("draft");
  });

  it("✅ on the suggestion publishes the post-mortem", async () => {
    const incidentId = await declareAndResolve("PM suggest accept");
    const [sug] = await publishSuggestions(incidentId);
    const out = await applyReaction(env as any, sug.channel, sug.ts, "white_check_mark", "U_pm_acceptor");
    expect(out).toEqual({ result: "accepted", kind: "publish_postmortem" });
    const pm = await pmStatus(incidentId);
    expect(pm?.status).toBe("published");
    expect(pm?.published_at).toBeTruthy();
    // The prompt is rewritten so the channel sees it went out (#189).
    const upd = slack.updated.find((u) => u.ts === sug.ts && u.channel === sug.channel);
    expect(upd?.text).toContain("published by <@U_pm_acceptor>");
    expect(upd?.text).not.toContain("React ✅");
  });

  it("❌ keeps the post-mortem as a draft", async () => {
    const incidentId = await declareAndResolve("PM suggest reject");
    const [sug] = await publishSuggestions(incidentId);
    const out = await applyReaction(env as any, sug.channel, sug.ts, "x", "U_pm_rejecter");
    expect(out).toEqual({ result: "rejected", kind: "publish_postmortem" });
    expect((await pmStatus(incidentId))?.status).toBe("draft");
    expect((await publishSuggestions(incidentId))[0].status).toBe("rejected");
    const upd = slack.updated.find((u) => u.ts === sug.ts);
    expect(upd?.text).toContain("kept as a draft by <@U_pm_rejecter>");
  });

  it("does not post a second prompt while one is pending", async () => {
    const incidentId = await declareAndResolve("PM suggest once");
    const again = await suggestPostmortemPublish(env as any, slack, incidentId);
    expect(again).toEqual({ posted: false, reason: "already_suggested" });
    expect(await publishSuggestions(incidentId)).toHaveLength(1);
  });

  it("skips incidents with no channel, no draft, or an already-published post-mortem", async () => {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO incidents (id, name, status, severity) VALUES (?, 'Lone', 'resolved', 'sev3')",
    ).bind(LONE).run();
    expect(await suggestPostmortemPublish(env as any, slack, LONE)).toEqual({ posted: false, reason: "no_channel" });

    await env.DB.prepare("INSERT OR IGNORE INTO incident_channels (incident_id, channel, do_id) VALUES (?, 'C_pmsug_lone', 'do_pmsug_lone')")
      .bind(LONE).run();
    expect(await suggestPostmortemPublish(env as any, slack, LONE)).toEqual({ posted: false, reason: "no_draft" });

    const store = new PostmortemStore(new D1Db(env.DB));
    await store.saveDraft(LONE, { summary: "s", impact: "i", root_cause: "r", contributing_factors: "c", action_items: [] });
    await store.publish(LONE);
    expect(await suggestPostmortemPublish(env as any, slack, LONE)).toEqual({ posted: false, reason: "already_published" });
    expect(slack.posted.filter((p) => p.channel === "C_pmsug_lone")).toHaveLength(0);
  });

  it("a ✅ after the post-mortem was published elsewhere is a no-op", async () => {
    const incidentId = await declareAndResolve("PM suggest late accept");
    const [sug] = await publishSuggestions(incidentId);
    await new PostmortemStore(new D1Db(env.DB)).publish(incidentId);
    const before = (await pmStatus(incidentId))?.published_at;

    const out = await applyReaction(env as any, sug.channel, sug.ts, "white_check_mark", "U_pm_late");
    expect(out.result).toBe("accepted");
    expect((await pmStatus(incidentId))?.published_at).toBe(before);
  });

  it("publishing from the web closes the pending prompt so a late reaction does nothing", async () => {
    const incidentId = await declareAndResolve("PM suggest web publish");
    await closePendingSuggestions(env as any, incidentId, "publish_postmortem", "accepted", "web:U_pm_web");
    const [sug] = await publishSuggestions(incidentId);
    expect(sug.status).toBe("accepted");
    expect(sug.decided_by).toBe("web:U_pm_web");
    expect(slack.updated.find((u) => u.ts === sug.ts)?.text).toContain("published by <@U_pm_web> (web)");
    const out = await applyReaction(env as any, sug.channel, sug.ts, "x", "U_pm_after");
    expect(out).toEqual({ result: "ignored", reason: "not_a_suggestion" });
  });
});
