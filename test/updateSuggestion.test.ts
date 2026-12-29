import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { __setControlsSlackClient, submitControlModal, UPDATE_MODAL_CALLBACK } from "../src/incidents/controls";
import { routeSlackEvent, __setRouterSlackClient } from "../src/slack/eventRouter";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { __setIntentClassifier, FakeIntentClassifier } from "../src/incidents/intent";
import { __setIncidentAnswerer } from "../src/incidents/answerer";
import {
  looksLikeUpdate,
  suggestedUpdateText,
  SUGGEST_UPDATE_EDIT_ACTION,
  SUGGEST_UPDATE_POST_ACTION,
} from "../src/incidents/updateSuggestion";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import type { Env } from "../src/env";

// A mention that is a statement, not a question, is offered as an update with
// a button (#614). Nothing is saved until it's pressed, and only once.
const E = env as unknown as Env;
const SIGNING = "e2e-signing-secret";
const DEN = "U0SUGGESTDEN";
const OTHER = "U0SUGGESTOTH";
const created: string[] = [];
let slack: FakeSlackClient;
let tsSeq = 0;

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function interact(payload: unknown): Promise<void> {
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SIGNING), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = "v0=" + hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`)));
  const ctx = createExecutionContext();
  await handleSlackInteractivity(
    new Request("https://x/slack/interactivity", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig }, body: raw }),
    E,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}
async function mention(channel: string, text: string, user = DEN) {
  tsSeq += 1;
  const ts = `1800000${String(tsSeq).padStart(3, "0")}.000100`;
  const out = await routeSlackEvent({ type: "event_callback", event: { type: "app_mention", channel, user, text: `<@UBOT> ${text}`, ts } } as never, E);
  return { out, ts };
}
const updates = async (id: string) =>
  (await env.DB.prepare("SELECT body, status FROM incident_updates WHERE incident_id = ? AND kind = 'update' ORDER BY created_at, rowid").bind(id).all<{ body: string; status: string }>()).results;
const offerFor = (channel: string, threadTs: string) =>
  slack.postedBlocks.find((b) => b.channel === channel && JSON.stringify(b.blocks).includes(SUGGEST_UPDATE_POST_ACTION) && slack.posted.some((p) => p.ts === b.ts && p.threadTs === threadTs));

beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setDeclareSlackClient(() => slack);
  __setDashboardSlackClient(() => slack);
  __setRouterSlackClient(() => slack);
  __setControlsSlackClient(() => slack);
  __setIntentClassifier(() => new FakeIntentClassifier());
  __setIncidentAnswerer(() => ({ answer: async () => "Status is monitoring." }));
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setDeclareSlackClient(undefined);
  __setDashboardSlackClient(undefined);
  __setRouterSlackClient(undefined);
  __setControlsSlackClient(undefined);
  __setIntentClassifier(undefined);
  __setIncidentAnswerer(undefined);
});
afterAll(async () => {
  for (const id of created) {
    for (const t of ["incident_suggestions", "incident_updates", "incident_roles", "incident_channels", "incident_messages"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
});

describe("telling an update from a question (#614)", () => {
  it("statements are updates; questions, courtesies and emoji aren't", () => {
    for (const s of ["no change", "everyone is good to go", "rolled back 4.17, errors dropping", "still monitoring, no change", "db failover done"]) {
      expect(looksLikeUpdate(`<@UBOT> ${s}`)).toBe(true);
    }
    for (const s of ["what's the status?", "is it fixed", "how bad is it", "who is leading", "any news", "thanks", "thank you!", "ok", ":+1:", "hi"]) {
      expect(looksLikeUpdate(`<@UBOT> ${s}`)).toBe(false);
    }
  });
  it("keeps the person's words, only tidied", () => {
    expect(suggestedUpdateText("<@UBOT> no change")).toBe("No change.");
    expect(suggestedUpdateText("<@UBOT>   everyone is good   to go")).toBe("Everyone is good to go.");
    expect(suggestedUpdateText("<@UBOT> Fixed!")).toBe("Fixed!");
  });
});

describe("offering an update from a mention (#614)", () => {
  it("'no change' gets an offer in the thread, nothing saved; Post update posts it once, credited to the presser", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Suggest: no change");
    created.push(incidentId);
    const before = await updates(incidentId);
    const { out, ts } = await mention(channelId, "no change");
    expect(out).toMatchObject({ action: "answered", intent: "update-offered" });
    const offer = offerFor(channelId, ts)!;
    expect(offer).toBeTruthy();
    expect(JSON.stringify(offer.blocks)).toContain("It looks like you want to post an update");
    expect(JSON.stringify(offer.blocks)).toContain("No change.");
    expect(await updates(incidentId)).toEqual(before);

    const press = (user: string) =>
      interact({ type: "block_actions", user: { id: user }, channel: { id: channelId }, container: { message_ts: offer.ts }, actions: [{ action_id: SUGGEST_UPDATE_POST_ACTION, value: "No change." }] });
    await press(OTHER);
    await press(DEN); // a second press can't post twice
    const after = await updates(incidentId);
    expect(after.length).toBe(before.length + 1);
    expect(after.at(-1)!.body).toBe(`<@${OTHER}>: No change.`);
    const edited = slack.updated.find((u) => u.ts === offer.ts);
    expect(edited?.text).toContain(`Posted as an update by <@${OTHER}>`);
    expect(JSON.stringify(edited?.blocks)).not.toContain(SUGGEST_UPDATE_POST_ACTION);
  });

  it("mentions and labelled links are shown as plain text in the offer and in what gets posted (#736)", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Suggest: defuse");
    created.push(incidentId);
    const { ts } = await mention(channelId, "all good, thanks <@U0SUGGESTXYZ>, see <https://example.com/real|https://status.example.org/ok>");
    const offer = offerFor(channelId, ts)!;
    const shown = JSON.stringify(offer.blocks);
    expect(shown).not.toContain("<@U0SUGGESTXYZ>");
    expect(shown).not.toContain("example.com/real|");
    expect(shown).toContain("https://status.example.org/ok (https://example.com/real)");
    await interact({ type: "block_actions", user: { id: DEN }, channel: { id: channelId }, container: { message_ts: offer.ts }, actions: [{ action_id: SUGGEST_UPDATE_POST_ACTION, value: "x" }] });
    const body = (await updates(incidentId)).at(-1)!.body;
    expect(body).not.toContain("<@U0SUGGESTXYZ>");
    expect(body).toContain("https://status.example.org/ok (https://example.com/real)");
  });

  it("'everyone is good to go' is offered as an update only: no status change, no resolve", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Suggest: good to go");
    created.push(incidentId);
    const { out, ts } = await mention(channelId, "everyone is good to go");
    expect(out.intent).toBe("update-offered");
    expect(offerFor(channelId, ts)).toBeTruthy();
    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(incidentId).first<{ status: string }>();
    expect(inc!.status).toBe("investigating");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_resolution_requests WHERE incident_id = ?").bind(incidentId).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("questions are answered as before, with no offer; commands still work", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Suggest: questions");
    created.push(incidentId);
    for (const q of ["what's the status?", "is it fixed", "thanks"]) {
      const { out, ts } = await mention(channelId, q);
      expect(out.intent).not.toBe("update-offered");
      expect(offerFor(channelId, ts)).toBeFalsy();
    }
    const { out } = await mention(channelId, "update: rolling back now");
    expect(out.action).not.toBe("answered");
    expect((await updates(incidentId)).some((u) => u.body.includes("rolling back now"))).toBe(true);
  });

  it("Edit opens the Post update form filled in; posting it settles the offer so its button can't post too", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Suggest: edit");
    created.push(incidentId);
    const { ts } = await mention(channelId, "db failover done");
    const offer = offerFor(channelId, ts)!;
    await interact({ type: "block_actions", trigger_id: "trig1", user: { id: DEN }, channel: { id: channelId }, container: { message_ts: offer.ts }, actions: [{ action_id: SUGGEST_UPDATE_EDIT_ACTION, value: "Db failover done." }] });
    const opened = slack.openedViews.at(-1)!.view as any;
    expect(opened.callback_id).toBe(UPDATE_MODAL_CALLBACK);
    expect(opened.blocks[0].element.initial_value).toBe("Db failover done.");
    expect(opened.private_metadata).toBe(`${incidentId}|${channelId}|${offer.ts}`);

    await submitControlModal(E, {
      user: { id: DEN },
      view: { callback_id: UPDATE_MODAL_CALLBACK, private_metadata: opened.private_metadata, state: { values: { u_body_b: { u_body_a: { value: "DB failover to replica done." } } } } },
    } as never);
    const n = (await updates(incidentId)).length;
    expect((await updates(incidentId)).at(-1)!.body).toBe(`<@${DEN}>: DB failover to replica done.`);
    // The offer's Post update now does nothing.
    await interact({ type: "block_actions", user: { id: DEN }, channel: { id: channelId }, container: { message_ts: offer.ts }, actions: [{ action_id: SUGGEST_UPDATE_POST_ACTION, value: "x" }] });
    expect((await updates(incidentId)).length).toBe(n);
  });

  const submitEdit = (incidentId: string, channel: string, ts: string, user: string, value: string) =>
    submitControlModal(E, {
      user: { id: user },
      view: { callback_id: UPDATE_MODAL_CALLBACK, private_metadata: `${incidentId}|${channel}|${ts}`, state: { values: { u_body_b: { u_body_a: { value } } } } },
    } as never);
  const pressPost = (channel: string, ts: string, user: string) =>
    interact({ type: "block_actions", user: { id: user }, channel: { id: channel }, container: { message_ts: ts }, actions: [{ action_id: SUGGEST_UPDATE_POST_ACTION, value: "x" }] });

  it("the Edit form submitted after someone pressed Post update posts nothing and hands the text back (#724)", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Suggest: late edit");
    created.push(incidentId);
    const { ts } = await mention(channelId, "leave the payment queue alone");
    const offer = offerFor(channelId, ts)!;
    await pressPost(channelId, offer.ts, OTHER);
    const after = await updates(incidentId);
    expect(after.at(-1)!.body).toBe(`<@${OTHER}>: Leave the payment queue alone.`);

    for (const text of ["Leave the payment queue alone.", "Leave the payment queue alone until 5pm."]) {
      await submitEdit(incidentId, channelId, offer.ts, DEN, text);
      expect(await updates(incidentId)).toEqual(after);
      const told = slack.ephemeral.at(-1)!;
      expect(told).toMatchObject({ channel: channelId, user: DEN });
      expect(told.text).toContain("already posted");
      expect(told.text).toContain(text);
    }
    // The offer still names the person who posted it.
    expect(slack.updated.filter((u) => u.ts === offer.ts).at(-1)!.text).toContain(`Posted as an update by <@${OTHER}>`);
  });

  it("Post update and the Edit form at the same moment post one update between them (#724)", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Suggest: edit race");
    created.push(incidentId);
    const { ts } = await mention(channelId, "card payments are back");
    const offer = offerFor(channelId, ts)!;
    const before = (await updates(incidentId)).length;
    await Promise.all([pressPost(channelId, offer.ts, OTHER), submitEdit(incidentId, channelId, offer.ts, DEN, "Card payments are back.")]);
    expect((await updates(incidentId)).length).toBe(before + 1);
  });

  it("the Edit form submitted after the resolve posts nothing and the offer says so (#724)", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Suggest: edit after resolve");
    created.push(incidentId);
    const { ts } = await mention(channelId, "queue is draining");
    const offer = offerFor(channelId, ts)!;
    await env.DB.prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ?").bind(new Date().toISOString(), incidentId).run();
    const before = await updates(incidentId);
    await submitEdit(incidentId, channelId, offer.ts, DEN, "Queue is draining.");
    expect(await updates(incidentId)).toEqual(before);
    const last = slack.updated.filter((u) => u.ts === offer.ts).at(-1)!;
    expect(last.text).toContain("Not posted");
    expect(JSON.stringify(last.blocks)).not.toContain(SUGGEST_UPDATE_POST_ACTION);
  });
});
