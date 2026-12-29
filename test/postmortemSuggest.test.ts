import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { announceWebPublish, applyPublishButton, applyReaction, closePendingSuggestions, recordSuggestion } from "../src/incidents/suggestions";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { __setPostmortemSummarizer } from "../src/postmortem/service";
import { __setDeclareSlackClient, declareIncident, resolveIncident } from "../src/incidents/commands";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { PM_KEEP_DRAFT_ACTION, PM_PUBLISH_ACTION, suggestPostmortemPublish } from "../src/postmortem/suggest";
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
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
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

/** A signed block_actions click on a message's button, through the real endpoint. */
async function clickOn(user: string, channel: string, messageTs: string, action_id: string, value: string) {
  const payload = {
    type: "block_actions",
    user: { id: user },
    channel: { id: channel },
    container: { type: "message", message_ts: messageTs, channel_id: channel },
    actions: [{ action_id, value }],
  };
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const t = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SLACK_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${t}:${raw}`));
  const sig = `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const ctx = createExecutionContext();
  const res = await handleSlackInteractivity(
    new Request("https://example.com/slack/interactivity", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": t, "X-Slack-Signature": sig },
      body: raw,
    }),
    env as any,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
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

describe("post-mortem publish suggestion (Publish / Keep as draft buttons)", () => {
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

  it("resolve posts one tracked prompt with Publish / Keep as draft buttons and no reactions", async () => {
    const incidentId = await declareAndResolve("PM suggest posts");
    const rows = await publishSuggestions(incidentId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");

    const msg = slack.postedBlocks.find((p) => p.ts === rows[0].ts);
    expect(msg?.channel).toBe(rows[0].channel);
    expect(msg?.text).toContain(incidentId);
    expect(msg?.text).not.toContain("React");
    const actions = (msg?.blocks as any[]).find((b) => b.type === "actions");
    expect(actions.elements.map((e: any) => e.action_id)).toEqual([PM_PUBLISH_ACTION, PM_KEEP_DRAFT_ACTION]);
    expect(slack.reactions.filter((r) => r.ts === rows[0].ts)).toHaveLength(0);
    expect((await pmStatus(incidentId))?.status).toBe("draft");
  });

  it("Publish publishes the post-mortem and the prompt loses its buttons", async () => {
    const incidentId = await declareAndResolve("PM suggest accept");
    const [sug] = await publishSuggestions(incidentId);
    const out = await applyPublishButton(env as any, sug.channel, sug.ts, true, "U_pm_acceptor");
    expect(out).toEqual({ result: "accepted", kind: "publish_postmortem" });
    const pm = await pmStatus(incidentId);
    expect(pm?.status).toBe("published");
    expect(pm?.published_at).toBeTruthy();
    const upd = slack.updated.find((u) => u.ts === sug.ts && u.channel === sug.channel);
    expect(upd?.text).toContain("published by <@U_pm_acceptor>");
    expect((upd?.blocks as any[]).some((b) => b.type === "actions")).toBe(false);
  });

  it("Publish on an empty draft is refused privately, and the prompt still works once it's written (#725)", async () => {
    const hints = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => hints);
    const incidentId = await declareAndResolve("PM suggest empty");
    const [sug] = await publishSuggestions(incidentId);
    const store = new PostmortemStore(new D1Db(env.DB));
    const blank = { summary: "", impact: "", root_cause: "", contributing_factors: "", action_items: [] };
    await store.saveDraft(incidentId, blank);

    expect(await applyPublishButton(env as any, sug.channel, sug.ts, true, "U_pm_empty"))
      .toEqual({ result: "ignored", reason: "empty_postmortem" });
    expect((await pmStatus(incidentId))?.status).toBe("draft");
    expect((await publishSuggestions(incidentId))[0].status).toBe("pending");
    expect(slack.updated.some((u) => u.ts === sug.ts)).toBe(false);
    const hint = hints.ephemeral.filter((e) => e.user === "U_pm_empty");
    expect(hint).toHaveLength(1);
    expect(hint[0].text).toContain("empty");

    await store.saveDraft(incidentId, { ...blank, summary: "Bad deploy" });
    expect(await applyPublishButton(env as any, sug.channel, sug.ts, true, "U_pm_empty"))
      .toEqual({ result: "accepted", kind: "publish_postmortem" });
    expect((await pmStatus(incidentId))?.status).toBe("published");
  });

  it("a real Publish click through the interactivity endpoint publishes", async () => {
    const incidentId = await declareAndResolve("PM suggest click endpoint");
    const [sug] = await publishSuggestions(incidentId);
    const res = await clickOn("U_pm_clicker", sug.channel, sug.ts, PM_PUBLISH_ACTION, incidentId);
    expect(res.status).toBe(200);
    expect((await pmStatus(incidentId))?.status).toBe("published");
    expect((await publishSuggestions(incidentId))[0].decided_by).toBe("U_pm_clicker");
    const audit = await env.DB.prepare(
      "SELECT detail FROM audit_log WHERE action = 'suggestion.accept' AND target_id = ? ORDER BY rowid DESC LIMIT 1",
    ).bind(incidentId).first<{ detail: string }>();
    expect(audit?.detail).toContain("button");
  });

  it("Keep as draft keeps the post-mortem a draft and removes the buttons", async () => {
    const incidentId = await declareAndResolve("PM suggest reject");
    const [sug] = await publishSuggestions(incidentId);
    const out = await applyPublishButton(env as any, sug.channel, sug.ts, false, "U_pm_rejecter");
    expect(out).toEqual({ result: "rejected", kind: "publish_postmortem" });
    expect((await pmStatus(incidentId))?.status).toBe("draft");
    expect((await publishSuggestions(incidentId))[0].status).toBe("rejected");
    const upd = slack.updated.find((u) => u.ts === sug.ts);
    expect(upd?.text).toContain("kept as a draft by <@U_pm_rejecter>");
    expect((upd?.blocks as any[]).some((b) => b.type === "actions")).toBe(false);
  });

  it("a ✅/❌ reaction on a button prompt does nothing", async () => {
    const incidentId = await declareAndResolve("PM suggest stray reaction");
    const [sug] = await publishSuggestions(incidentId);
    expect(await applyReaction(env as any, sug.channel, sug.ts, "white_check_mark", "U_pm_react"))
      .toEqual({ result: "ignored", reason: "buttons_only" });
    expect(await applyReaction(env as any, sug.channel, sug.ts, "x", "U_pm_react"))
      .toEqual({ result: "ignored", reason: "buttons_only" });
    expect((await pmStatus(incidentId))?.status).toBe("draft");
    expect((await publishSuggestions(incidentId))[0].status).toBe("pending");
  });

  it("a second click after the decision re-settles the prompt and changes nothing", async () => {
    const incidentId = await declareAndResolve("PM suggest double click");
    const [sug] = await publishSuggestions(incidentId);
    await applyPublishButton(env as any, sug.channel, sug.ts, false, "U_pm_first");
    const out = await applyPublishButton(env as any, sug.channel, sug.ts, true, "U_pm_second");
    expect(out).toEqual({ result: "ignored", reason: "already_decided" });
    expect((await pmStatus(incidentId))?.status).toBe("draft");
    const last = slack.updated.filter((u) => u.ts === sug.ts).at(-1);
    expect(last?.text).toContain("kept as a draft by <@U_pm_first>");
  });

  it("a legacy ✅ prompt still publishes on ✅ and clears the bot's seeded reactions", async () => {
    const incidentId = await declareAndResolve("PM suggest legacy");
    const [btn] = await publishSuggestions(incidentId);
    // Simulate a prompt posted before the buttons: no ui payload, seeded ✅/❌.
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ? AND kind = 'publish_postmortem'").bind(incidentId).run();
    const ts = await slack.postMessage(btn.channel, "legacy prompt");
    await recordSuggestion(env as any, { incidentId, channel: btn.channel, ts, kind: "publish_postmortem" });
    await slack.addReaction(btn.channel, ts, "white_check_mark");
    await slack.addReaction(btn.channel, ts, "x");

    const out = await applyReaction(env as any, btn.channel, ts, "white_check_mark", "U_pm_legacy");
    expect(out).toEqual({ result: "accepted", kind: "publish_postmortem" });
    expect((await pmStatus(incidentId))?.status).toBe("published");
    expect(slack.reactions.filter((r) => r.ts === ts)).toHaveLength(0);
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

  it("Publish after the post-mortem was published elsewhere is a no-op", async () => {
    const incidentId = await declareAndResolve("PM suggest late accept");
    const [sug] = await publishSuggestions(incidentId);
    await new PostmortemStore(new D1Db(env.DB)).publish(incidentId);
    const before = (await pmStatus(incidentId))?.published_at;

    const out = await applyPublishButton(env as any, sug.channel, sug.ts, true, "U_pm_late");
    expect(out.result).toBe("accepted");
    expect((await pmStatus(incidentId))?.published_at).toBe(before);
  });

  it("a web publish after Keep as draft rewrites the prompt to published (#308)", async () => {
    const incidentId = await declareAndResolve("PM suggest web after keep");
    const [sug] = await publishSuggestions(incidentId);
    await applyPublishButton(env as any, sug.channel, sug.ts, false, "U_pm_keeper");
    await new PostmortemStore(new D1Db(env.DB)).publish(incidentId);
    const postsBefore = slack.posted.length;

    await announceWebPublish(env as any, incidentId, "web:U_pm_web2");
    const [after] = await publishSuggestions(incidentId);
    expect(after.status).toBe("accepted");
    expect(after.decided_by).toBe("web:U_pm_web2");
    const last = slack.updated.filter((u) => u.ts === sug.ts).at(-1);
    expect(last?.text).toContain("published by <@U_pm_web2> (web)");
    expect(last?.text).not.toContain("kept as a draft");
    // The prompt was rewritten, so no extra note is posted.
    expect(slack.posted.length).toBe(postsBefore);
    // A late click on the old prompt still changes nothing.
    const before = (await pmStatus(incidentId))?.published_at;
    await applyPublishButton(env as any, sug.channel, sug.ts, true, "U_pm_late2");
    expect((await pmStatus(incidentId))?.published_at).toBe(before);
  });

  it("a web publish with no prompt to rewrite posts a note in the channel (#308)", async () => {
    const incidentId = await declareAndResolve("PM suggest web no prompt");
    const [sug] = await publishSuggestions(incidentId);
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(incidentId).run();
    await new PostmortemStore(new D1Db(env.DB)).publish(incidentId);

    await announceWebPublish(env as any, incidentId, "web:U_pm_web3");
    const note = slack.posted.filter((p) => p.channel === sug.channel).at(-1);
    expect(note?.text).toContain(`The post-mortem for *${incidentId}* was published by <@U_pm_web3> (web)`);
  });

  it("publishing from the web closes the pending prompt so a late click does nothing", async () => {
    const incidentId = await declareAndResolve("PM suggest web publish");
    await closePendingSuggestions(env as any, incidentId, "publish_postmortem", "accepted", "web:U_pm_web");
    const [sug] = await publishSuggestions(incidentId);
    expect(sug.status).toBe("accepted");
    expect(sug.decided_by).toBe("web:U_pm_web");
    expect(slack.updated.find((u) => u.ts === sug.ts)?.text).toContain("published by <@U_pm_web> (web)");
    const out = await applyPublishButton(env as any, sug.channel, sug.ts, false, "U_pm_after");
    expect(out).toEqual({ result: "ignored", reason: "already_decided" });
    // The late click must not change anything (this test never published).
    expect((await pmStatus(incidentId))?.status).toBe("draft");
    expect((await publishSuggestions(incidentId))[0].decided_by).toBe("web:U_pm_web");
  });
});
