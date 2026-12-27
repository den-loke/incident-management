import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import {
  __setJointResolveSlackClient,
  requestResolve,
  confirmResolve,
  getResolutionRequest,
  cancelledResolveBlocks,
  confirmedResolveBlocks,
} from "../src/incidents/jointResolve";
import { applyReaction } from "../src/incidents/suggestions";
import { __setPostmortemSummarizer } from "../src/postmortem/service";
import { declareIncident, postIncidentUpdate } from "../src/incidents/commands";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { D1Db } from "../src/status/d1";
import { PostmortemStore } from "../src/postmortem/store";

async function channelOf(incidentId: string): Promise<string> {
  const row = await new D1Db(env.DB).get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return row?.channel ?? "";
}

/** A signed block_actions click through the real interactivity endpoint. */
async function click(user: string, channel: string, messageTs: string, action_id: string) {
  const payload = {
    type: "block_actions",
    user: { id: user },
    channel: { id: channel },
    container: { type: "message", message_ts: messageTs, channel_id: channel },
    actions: [{ action_id, value: "x" }],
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

describe("joint sign-off resolve", () => {
  beforeEach(() => {
    __setIncidentClientOverrides({
      slack: () => new FakeSlackClient(false),
      summarizer: () => new FakeSummarizer(),
    });
    __setJointResolveSlackClient(() => new FakeSlackClient(false));
    __setPostmortemSummarizer(() => new FakeSummarizer());
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setJointResolveSlackClient(undefined);
    __setPostmortemSummarizer(undefined);
    for (const t of ["incident_resolution_requests", "postmortem_action_items", "postmortems", "incident_roles", "incident_updates", "incidents", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  async function declare(name = "Joint resolve incident") {
    const { incidentId } = await declareIncident(env as any, name);
    return incidentId;
  }

  it("records a pending request and does not resolve yet", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG", "believed fixed");

    const pending = await getResolutionRequest(env as any, id);
    expect(pending?.requested_by).toBe("U_ENG");
    expect(pending?.note).toBe("believed fixed");

    const inc = await new D1Db(env.DB).get<{ status: string }>(
      "SELECT status FROM incidents WHERE id = ?",
      [id],
    );
    expect(inc?.status).not.toBe("resolved");
  });

  it("a double click posts one card, and an older card cannot confirm a newer request (#233)", async () => {
    const fake = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => fake);
    const id = await declare("Double click resolve");
    const ch = await channelOf(id);

    // Two identical requests in the same instant: one request, one card.
    await Promise.all([
      requestResolve(env as any, id, ch, "U_SUP", undefined),
      requestResolve(env as any, id, ch, "U_SUP", undefined),
    ]);
    expect(fake.postedBlocks.filter((b) => b.channel === ch)).toHaveLength(1);
    const first = fake.postedBlocks.find((b) => b.channel === ch)!;

    // A different request replaces it: the old card is closed, not left live.
    await requestResolve(env as any, id, ch, "U_ENG", "rolled back the deploy");
    const second = fake.postedBlocks.filter((b) => b.channel === ch).at(-1)!;
    expect(second.ts).not.toBe(first.ts);
    expect(fake.updated.some((u) => u.ts === first.ts && !JSON.stringify(u.blocks).includes("confirm_resolve"))).toBe(true);

    // Even a click on the stale card (as if it were still live) refuses.
    const stale = await confirmResolve(env as any, id, "U_OTHER", { cardTs: first.ts });
    expect(stale).toEqual({ ok: false, reason: "stale_card" });
    expect(await getResolutionRequest(env as any, id)).not.toBeNull();

    // The current card works.
    expect((await confirmResolve(env as any, id, "U_OTHER", { cardTs: second.ts })).ok).toBe(true);
    await env.DB.prepare("DELETE FROM incident_suggestions").run();
  });

  /** A Slack that refuses the confirm card while `down` is true. */
  class FlakyCards extends FakeSlackClient {
    down = true;
    override async postBlocks(channel: string, text: string, blocks: unknown[]): Promise<string> {
      if (this.down) throw new Error("slack chat.postMessage failed: not_in_channel");
      return super.postBlocks(channel, text, blocks);
    }
  }

  it("repeating a request whose card couldn't be posted posts one card (#580)", async () => {
    const fake = new FlakyCards(false);
    __setJointResolveSlackClient(() => fake);
    const id = await declare("Card lost");
    const ch = await channelOf(id);

    const first = await requestResolve(env as any, id, ch, "U_ENG", "fixed");
    expect(first).toMatchObject({ requested_by: "U_ENG", card_posted: false });
    // Still failing: still says so.
    expect((await requestResolve(env as any, id, ch, "U_ENG", "fixed"))?.card_posted).toBe(false);

    fake.down = false;
    const again = await Promise.all([1, 2, 3].map(() => requestResolve(env as any, id, ch, "U_ENG", "fixed")));
    expect(again.every((r) => r?.card_posted)).toBe(true);
    await requestResolve(env as any, id, ch, "U_ENG", "fixed");
    const cards = fake.postedBlocks.filter((b) => b.channel === ch);
    expect(cards).toHaveLength(1);

    // One request on the timeline, and the late card confirms it.
    const steps = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE 'Resolve requested%'").bind(id).all();
    expect(steps.results).toHaveLength(1);
    expect((await confirmResolve(env as any, id, "U_SUP", { cardTs: cards[0].ts })).ok).toBe(true);
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("a repeat while the first card is still being posted doesn't post a second (#580, #233)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const posting = new Promise<void>((r) => (entered = r));
    class SlowCards extends FakeSlackClient {
      override async postBlocks(channel: string, text: string, blocks: unknown[]): Promise<string> {
        entered();
        await gate;
        return super.postBlocks(channel, text, blocks);
      }
    }
    const fake = new SlowCards(false);
    __setJointResolveSlackClient(() => fake);
    const id = await declare("Card in flight");
    const ch = await channelOf(id);
    const first = requestResolve(env as any, id, ch, "U_ENG", "fixed");
    await posting;
    await requestResolve(env as any, id, ch, "U_ENG", "fixed");
    release();
    expect((await first)?.card_posted).toBe(true);
    expect(fake.postedBlocks.filter((b) => b.channel === ch)).toHaveLength(1);
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("a run that died before posting the card doesn't block the retry for good (#580)", async () => {
    const fake = new FlakyCards(false);
    __setJointResolveSlackClient(() => fake);
    const id = await declare("Card claim stale");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG", "fixed");
    await env.DB.prepare("UPDATE incident_resolution_requests SET card_claimed_at = '2020-01-01T00:00:00.000Z' WHERE incident_id = ?").bind(id).run();
    fake.down = false;
    await requestResolve(env as any, id, ch, "U_ENG", "fixed");
    expect(fake.postedBlocks.filter((b) => b.channel === ch)).toHaveLength(1);
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("confirm by a different person resolves + auto-drafts the post-mortem", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG", "believed fixed");

    const outcome = await confirmResolve(env as any, id, "U_SUPPORT");
    expect(outcome.ok).toBe(true);

    const inc = await new D1Db(env.DB).get<{ status: string; resolved_at: string | null }>(
      "SELECT status, resolved_at FROM incidents WHERE id = ?",
      [id],
    );
    expect(inc?.status).toBe("resolved");
    expect(inc?.resolved_at).not.toBeNull();

    // Auto-draft ran on resolve.
    const pm = await new PostmortemStore(new D1Db(env.DB)).get(id);
    expect(pm?.status).toBe("draft");

    // The pending request is now confirmed (no longer open).
    expect(await getResolutionRequest(env as any, id)).toBeNull();
  });

  it("treats a note with nothing visible as no note (#523)", async () => {
    for (const blank of ["\u2060\u200b", "   "]) {
      const id = await declare(`Blank note ${JSON.stringify(blank)}`);
      const ch = await channelOf(id);
      const req = await requestResolve(env as any, id, ch, "U_ENG", blank);
      expect(req?.note).toBeNull();

      expect((await confirmResolve(env as any, id, "U_SUPPORT")).ok).toBe(true);
      const bodies = (
        await new D1Db(env.DB).all<{ body: string; status: string }>(
          "SELECT body, status FROM incident_updates WHERE incident_id = ? ORDER BY created_at, rowid",
          [id],
        )
      ).map((u) => u.body);
      expect(bodies).toContain("Resolve requested by U_ENG.");
      expect(bodies.some((b) => /\u200b|\u2060/.test(b) || /^\s*$/.test(b))).toBe(false);
      expect(bodies.at(-1)).toBe("Incident resolved.");
    }
  });

  it("a request stored with an invisible note still resolves with the default text (#523)", async () => {
    const id = await declare("Legacy blank note");
    await env.DB.prepare("INSERT INTO incident_resolution_requests (incident_id, requested_by, note) VALUES (?, ?, ?)")
      .bind(id, "U_ENG", "\u200b ")
      .run();
    expect((await confirmResolve(env as any, id, "U_SUPPORT")).ok).toBe(true);
    const last = await new D1Db(env.DB).get<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      [id],
    );
    expect(last?.body).toBe("Incident resolved.");
  });

  it("refuses confirm by the same person who requested", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG");
    expect(await confirmResolve(env as any, id, "U_ENG")).toEqual({
      ok: false,
      reason: "same_person",
    });
    const inc = await new D1Db(env.DB).get<{ status: string }>(
      "SELECT status FROM incidents WHERE id = ?",
      [id],
    );
    expect(inc?.status).not.toBe("resolved");
  });

  it("refuses confirm when there is no open request", async () => {
    const id = await declare();
    expect(await confirmResolve(env as any, id, "U_SUPPORT")).toEqual({
      ok: false,
      reason: "no_request",
    });
  });

  it("confirming swaps the request's button for who requested and confirmed", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare("Confirm updates request message");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U0ENGINEER", "rolled back");
    const reqMsg = slack.postedBlocks.find((b) => b.channel === ch);
    expect(JSON.stringify(reqMsg?.blocks)).toContain("confirm_resolve");

    expect(await confirmResolve(env as any, id, "U0SUPPORT")).toEqual({ ok: true });

    const upd = slack.updated.find((u) => u.channel === ch && u.ts === reqMsg!.ts);
    expect(upd).toBeTruthy();
    const blocks = JSON.stringify(upd!.blocks);
    expect(blocks).not.toContain("confirm_resolve");
    expect(blocks).toContain("confirmed by <@U0SUPPORT>");
    expect(blocks).toContain("Requested by <@U0ENGINEER>");
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("a broadcast in the resolve note stays inert on the confirmed card (#539)", () => {
    const card = JSON.stringify(confirmedResolveBlocks("U0ENGINEER", "U0SUPPORT", "<!channel> rolled back"));
    expect(card).not.toContain("<!channel>");
    expect(card).toContain("rolled back");
  });

  it("every line of a multi-line note is quoted, and struck through once cancelled (#698)", () => {
    const note = "first\n\n- second";
    expect(JSON.stringify(confirmedResolveBlocks("U0ENGINEER", "U0SUPPORT", note))).toContain("\\n> first\\n>\\n> - second");
    const req = { incident_id: "INC-1", requested_by: "U0ENGINEER", requested_at: "", note, confirmed_by: null, confirmed_at: null };
    expect(JSON.stringify(cancelledResolveBlocks(req, "why"))).toContain("\\n> ~first~\\n>\\n> ~- second~");
  });

  async function statusOf(id: string): Promise<string | undefined> {
    const row = await new D1Db(env.DB).get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [id]);
    return row?.status;
  }

  it("the request card has Confirm and Cancel buttons and no seeded reactions", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare("Buttons only card");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U0MANAGER");
    const reqMsg = slack.postedBlocks.find((b) => b.channel === ch)!;
    const actions = (reqMsg.blocks as any[]).find((b) => b.type === "actions");
    expect(actions.elements.map((e: any) => e.action_id)).toEqual(["confirm_resolve", "cancel_resolve"]);
    expect(slack.reactions.filter((r) => r.ts === reqMsg.ts)).toHaveLength(0);
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("Cancel on the request cancels it, and its Confirm button can no longer resolve", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare("Rejected resolve request");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U0MANAGER", "workaround is holding");
    const reqMsg = slack.postedBlocks.find((b) => b.channel === ch)!;

    const res = await click("U0SUPPORT", ch, reqMsg.ts, "cancel_resolve");
    expect(res.status).toBe(200);
    expect(await getResolutionRequest(env as any, id)).toBeNull();

    // The card loses its button and says who rejected it.
    const upd = slack.updated.find((u) => u.channel === ch && u.ts === reqMsg.ts);
    const blocks = JSON.stringify(upd?.blocks);
    expect(blocks).not.toContain("confirm_resolve");
    expect(blocks).toContain("cancelled");
    expect(blocks).toContain("by <@U0SUPPORT>");
    expect(blocks).not.toContain("cancel_resolve");

    // A later click on the stale Confirm button does nothing.
    expect(await confirmResolve(env as any, id, "U0SUPPORT")).toEqual({ ok: false, reason: "no_request" });
    expect(await statusOf(id)).not.toBe("resolved");
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("a status change after the request voids it", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare("Status moved after request");
    const ch = await channelOf(id);
    // Declared as Investigating; move on first so "it came back" is a real change (#489).
    expect(await postIncidentUpdate(env as any, id, "watching", "monitoring")).toBe(true);
    await requestResolve(env as any, id, ch, "U0MANAGER", "workaround is holding");
    const reqMsg = slack.postedBlocks.find((b) => b.channel === ch)!;

    expect(await postIncidentUpdate(env as any, id, "it came back", "investigating")).toBe(true);
    expect(await getResolutionRequest(env as any, id)).toBeNull();
    const upd = slack.updated.find((u) => u.channel === ch && u.ts === reqMsg.ts);
    expect(JSON.stringify(upd?.blocks)).toContain("status moved to Investigating");

    // Neither the button nor a late ✅ on the old card resolves it.
    expect(await confirmResolve(env as any, id, "U0SUPPORT")).toEqual({ ok: false, reason: "no_request" });
    const late = await applyReaction(env as any, ch, reqMsg.ts, "white_check_mark", "U0SUPPORT");
    expect(late.result).toBe("ignored");
    expect(await statusOf(id)).toBe("investigating");

    // A fresh request after that works normally.
    await requestResolve(env as any, id, ch, "U0MANAGER", "really fixed now");
    expect(await confirmResolve(env as any, id, "U0SUPPORT")).toEqual({ ok: true });
    expect(await statusOf(id)).toBe("resolved");
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("an update without a status change keeps the request", async () => {
    const id = await declare("Plain update keeps request");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U0MANAGER", "fixed");
    expect(await postIncidentUpdate(env as any, id, "still watching graphs")).toBe(true);
    expect((await getResolutionRequest(env as any, id))?.requested_by).toBe("U0MANAGER");
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("an update that re-states the current status keeps the request (#489)", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare("Same status keeps request");
    const ch = await channelOf(id);
    expect(await postIncidentUpdate(env as any, id, "watching", "monitoring")).toBe(true);
    await requestResolve(env as any, id, ch, "U0MANAGER", "fixed");
    const reqMsg = slack.postedBlocks.find((b) => b.channel === ch)!;
    expect(await postIncidentUpdate(env as any, id, "Holding steady", "monitoring")).toBe(true);
    expect((await getResolutionRequest(env as any, id))?.requested_by).toBe("U0MANAGER");
    const upd = slack.updated.find((u) => u.channel === ch && u.ts === reqMsg.ts);
    expect(JSON.stringify(upd?.blocks ?? "")).not.toContain("status moved");
    expect(await confirmResolve(env as any, id, "U0SUPPORT")).toEqual({ ok: true });
    expect(await statusOf(id)).toBe("resolved");
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("treats a web confirm by the Slack requester as the same person", async () => {
    const id = await declare("Cross-surface self confirm");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U0ENGINEER");
    expect(await confirmResolve(env as any, id, "web:U0ENGINEER")).toEqual({
      ok: false,
      reason: "same_person",
    });
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("concurrent confirms resolve exactly once", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG", "fixed");
    const outcomes = await Promise.all([
      confirmResolve(env as any, id, "U_SUP"),
      confirmResolve(env as any, id, "U_MGR"),
      confirmResolve(env as any, id, "web:U_SUP"),
    ]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    const resolvedRows = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ? AND status = 'resolved'",
    ).bind(id).first<{ n: number }>();
    expect(resolvedRows!.n).toBe(1);
  });

  it("a resolved incident takes no new resolve request or update", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG");
    expect((await confirmResolve(env as any, id, "U_SUP")).ok).toBe(true);

    expect(await requestResolve(env as any, id, ch, "U_ENG", "again")).toBeNull();
    expect(await getResolutionRequest(env as any, id)).toBeNull();

    expect(await postIncidentUpdate(env as any, id, "still broken", "investigating")).toBe(false);
    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first<{ status: string }>();
    expect(inc?.status).toBe("resolved");
  });

  it("a web request is shown as a mention of the person, not web:U…", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare();
    await requestResolve(env as any, id, await channelOf(id), "web:U0CPTK92RAL");
    const posted = JSON.stringify(slack.posted);
    expect(posted).toContain("<@U0CPTK92RAL>");
    expect(posted).not.toContain("web:U0CPTK92RAL");
  });
  it("the timeline records the request, a cancellation, and who signed off (#378)", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare("Sign-off history on the timeline");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U0SUPPORT", "merchant informed");
    // A double click adds no second entry.
    await requestResolve(env as any, id, ch, "U0SUPPORT", "merchant informed");
    const reqMsg = slack.postedBlocks.find((b) => b.channel === ch)!;
    expect((await click("U0ENGLEAD", ch, reqMsg.ts, "cancel_resolve")).status).toBe(200);
    await requestResolve(env as any, id, ch, "U0ENGLEAD");
    expect(await confirmResolve(env as any, id, "web:U0MANAGER")).toEqual({ ok: true });

    const rows = await new D1Db(env.DB).all<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ? ORDER BY created_at",
      [id],
    );
    const bodies = rows.map((r) => r.body);
    expect(bodies.filter((b) => b.startsWith("Resolve requested by <@U0SUPPORT>")).length).toBe(1);
    expect(bodies).toContain("Resolve requested by <@U0SUPPORT>: merchant informed");
    expect(bodies).toContain("Resolve request by <@U0SUPPORT> cancelled by <@U0ENGLEAD>.");
    expect(bodies).toContain("Resolve requested by <@U0ENGLEAD>.");
    expect(bodies).toContain("Resolve confirmed by <@U0MANAGER> (requested by <@U0ENGLEAD>).");
    // The resolve body itself (proposed to Statuspage) carries no names.
    expect(bodies).toContain("Incident resolved.");
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("a status change that voids a request is on the timeline (#378)", async () => {
    const id = await declare("Voided request on the timeline");
    const ch = await channelOf(id);
    // Declared as Investigating; move on first so "it came back" is a real change (#489).
    expect(await postIncidentUpdate(env as any, id, "watching", "monitoring")).toBe(true);
    await requestResolve(env as any, id, ch, "U0MANAGER", "holding");
    expect(await postIncidentUpdate(env as any, id, "it came back", "investigating")).toBe(true);
    const rows = await new D1Db(env.DB).all<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ?",
      [id],
    );
    expect(rows.some((r) => r.body.startsWith("Resolve request by <@U0MANAGER> cancelled: the status moved to"))).toBe(true);
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });
});
