import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeSlackEvent, __setRouterSlackClient } from "../src/slack/eventRouter";
import {
  __resetIncidentClientOverrides,
  __setIncidentClientOverrides,
} from "../src/incident";
import {
  __setJointResolveSlackClient,
  confirmResolve,
  getResolutionRequest,
} from "../src/incidents/jointResolve";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { __setDeclareSlackClient } from "../src/incidents/commands";

let slack: FakeSlackClient;

beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({
    slack: () => slack,
    summarizer: () => new FakeSummarizer(),
  });
  __setJointResolveSlackClient(() => slack);
  __setStakeholderSlackClient(() => slack);
  __setDeclareSlackClient(() => slack);
  __setRouterSlackClient(() => slack);
});
afterEach(async () => {
  // Clear child rows so later files can delete their own incidents (FKs).
  await new Promise((r) => setTimeout(r, 50));
  for (const t of ["incident_resolution_requests", "incident_roles", "incident_messages", "incident_suggestions"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  __resetIncidentClientOverrides();
  __setJointResolveSlackClient(undefined);
  __setStakeholderSlackClient(undefined);
  __setDeclareSlackClient(undefined);
  __setRouterSlackClient(undefined);
});

/** Click the "Request resolve" button on the plain-"resolve" prompt (#200). */
async function clickConfirmResolve(channel: string, user: string, note?: string): Promise<void> {
  const { handleSlackInteractivity } = await import("../src/slack/interactivity");
  const { createExecutionContext, waitOnExecutionContext } = await import("cloudflare:test");
  const prompt = [...slack.ephemeral].reverse().find((e) => e.channel === channel && e.user === user);
  const value =
    note ??
    ((prompt?.blocks as { type: string; elements?: { action_id: string; value: string }[] }[] | undefined)
      ?.flatMap((b) => b.elements ?? [])
      .find((e) => e.action_id === "confirm_resolve_request")?.value ?? "");
  const payload = { type: "block_actions", user: { id: user }, channel: { id: channel }, actions: [{ action_id: "confirm_resolve_request", value }] };
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SLACK_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`));
  const sig = `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const req = new Request("https://example.com/slack/interactivity", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
    body: raw,
  });
  const ctx = createExecutionContext();
  await handleSlackInteractivity(req, env as any, ctx);
  await waitOnExecutionContext(ctx);
}

function callbackEvent(event: Record<string, unknown>) {
  return { type: "event_callback", event } as Parameters<
    typeof routeSlackEvent
  >[0];
}

describe("routeSlackEvent", () => {
  it("publishes the Home tab on app_home_opened", async () => {
    const res = await routeSlackEvent(
      callbackEvent({ type: "app_home_opened", user: "U_ALICE", tab: "home" }),
      env as any,
    );
    expect(res.action).toBe("home-published");
    expect(slack.publishedViews).toHaveLength(1);
    expect(slack.publishedViews[0].userId).toBe("U_ALICE");
  });

  it("does not publish for a non-home tab open", async () => {
    const res = await routeSlackEvent(
      callbackEvent({
        type: "app_home_opened",
        user: "U_ALICE",
        tab: "messages",
      }),
      env as any,
    );
    expect(res.action).toBe("home-published");
    expect(slack.publishedViews).toHaveLength(0);
  });

  it("'@bot declare' with no title opens nothing and asks for a title (#235)", async () => {
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents").first<{ n: number }>();
    for (const text of ["<@U_BOT> declare", "<@U_BOT> declare:  ", "<@U_BOT> declare -", "<@U_BOT> declare [E2E]", "<@U_BOT> declare [DRILL]"]) {
      const res = await routeSlackEvent(
        callbackEvent({ type: "app_mention", channel: "C_ORIGIN", user: "U1", text }),
        env,
      );
      expect(res.action).toBe("ignored");
    }
    const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents").first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
    expect(slack.ephemeral.at(-1)?.text).toContain("@bot declare");
  });

  it("'@bot declare' with a title over 200 characters opens nothing and says how long it is (#348)", async () => {
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents").first<{ n: number }>();
    const res = await routeSlackEvent(
      callbackEvent({ type: "app_mention", channel: "C_ORIGIN", user: "U1", text: `<@U_BOT> declare ${"x".repeat(250)}` }),
      env,
    );
    expect(res.action).toBe("ignored");
    const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents").first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
    expect(slack.ephemeral.at(-1)?.text).toContain("250 characters");
  });

  it("declares a new incident on a declare trigger and records the channel map", async () => {
    const res = await routeSlackEvent(
      callbackEvent({
        type: "app_mention",
        channel: "C_ORIGIN",
        user: "U1",
        text: "<@U_BOT> declare Checkout is down",
      }),
      env,
    );

    expect(res.action).toBe("declared");
    expect(res.incidentId).toBeTruthy();
    expect(res.channelId).toBeTruthy();

    const row = await env.DB.prepare(
      "SELECT incident_id, do_id FROM incident_channels WHERE channel = ?",
    )
      .bind(res.channelId)
      .first<{ incident_id: string; do_id: string }>();
    expect(row?.incident_id).toBe(res.incidentId);
  });

  it("drops the punctuation after \"Declare:\" from the incident name", async () => {
    const declared = await routeSlackEvent(
      callbackEvent({ type: "app_mention", channel: "C_ORIGIN_COLON", user: "U1", text: "<@U_BOT> Declare: checkout slow" }),
      env,
    );
    const row = await env.DB.prepare("SELECT name FROM incidents WHERE id = ?").bind(declared.incidentId).first<{ name: string }>();
    expect(row?.name).toBe("checkout slow");
  });

  it("stores a declared title as typed, not with Slack's &amp; escaping (#359)", async () => {
    const declared = await routeSlackEvent(
      callbackEvent({
        type: "app_mention",
        channel: "C_ORIGIN_AMP",
        user: "U1",
        text: "<@U_BOT> declare Fish &amp; chips orders failing for &lt;50 venues &amp;lt;3",
      }),
      env,
    );
    const row = await env.DB.prepare("SELECT name FROM incidents WHERE id = ?").bind(declared.incidentId).first<{ name: string }>();
    // &amp; is decoded last, so a literally typed "&lt;" stays "&lt;".
    expect(row?.name).toBe("Fish & chips orders failing for <50 venues &lt;3");
  });

  it("routes a subsequent message in the incident channel to its DO", async () => {
    const declared = await routeSlackEvent(
      callbackEvent({
        type: "app_mention",
        channel: "C_ORIGIN2",
        user: "U1",
        text: "<@U_BOT> declare Payments degraded",
      }),
      env,
    );
    const incidentChannel = declared.channelId!;

    const routed = await routeSlackEvent(
      callbackEvent({
        type: "message",
        channel: incidentChannel,
        user: "U2",
        text: "still investigating",
      }),
      env,
    );

    expect(routed.action).toBe("routed");
    expect(routed.incidentId).toBe(declared.incidentId);
  });

  it("requests resolution on a resolve trigger, then a different person confirms", async () => {
    const declared = await routeSlackEvent(
      callbackEvent({
        type: "app_mention",
        channel: "C_ORIGIN_RESOLVE",
        user: "U1",
        text: "<@U_BOT> declare API latency spike",
      }),
      env,
    );
    const incidentChannel = declared.channelId!;

    const requested = await routeSlackEvent(
      callbackEvent({
        type: "message",
        channel: incidentChannel,
        user: "U2",
        text: "ok let's resolve the incident: root cause was a bad deploy",
      }),
      env,
    );

    // A plain message only prompts (#200); the click REQUESTS resolution.
    expect(requested.action).toBe("confirm-prompted");
    expect(await getResolutionRequest(env, declared.incidentId!)).toBeNull();
    await clickConfirmResolve(incidentChannel, "U2");
    expect(requested.incidentId).toBe(declared.incidentId);
    const pending = await getResolutionRequest(env, declared.incidentId!);
    expect(pending?.requested_by).toBe("U2");
    expect(pending?.note).toContain("root cause was a bad deploy");

    // A DIFFERENT person confirms -> actually resolves (final note posted).
    const outcome = await confirmResolve(env, declared.incidentId!, "U3");
    expect(outcome.ok).toBe(true);
    const finalPost = slack.posted.at(-1);
    expect(finalPost?.text).toContain("root cause was a bad deploy");
  });

  it("refuses confirm by the same person who requested", async () => {
    const declared = await routeSlackEvent(
      callbackEvent({
        type: "app_mention",
        channel: "C_ORIGIN_RESOLVE_SAME",
        user: "U1",
        text: "<@U_BOT> declare Same-person guard",
      }),
      env,
    );
    await routeSlackEvent(
      callbackEvent({
        type: "message",
        channel: declared.channelId!,
        user: "U2",
        text: "resolve incident",
      }),
      env,
    );
    await clickConfirmResolve(declared.channelId!, "U2");
    const outcome = await confirmResolve(env, declared.incidentId!, "U2");
    expect(outcome).toEqual({ ok: false, reason: "same_person" });
  });

  it("treats a bare 'resolve' with no note as a resolve trigger (request)", async () => {
    const declared = await routeSlackEvent(
      callbackEvent({
        type: "app_mention",
        channel: "C_ORIGIN_RESOLVE2",
        user: "U1",
        text: "<@U_BOT> declare Cache stampede",
      }),
      env,
    );

    const requested = await routeSlackEvent(
      callbackEvent({
        type: "message",
        channel: declared.channelId!,
        user: "U2",
        text: "resolve incident",
      }),
      env,
    );

    expect(requested.action).toBe("confirm-prompted");
    const prompt = slack.ephemeral.at(-1);
    expect(prompt?.user).toBe("U2");
    expect(JSON.stringify(prompt?.blocks)).toContain("confirm_resolve_request");
  });

  it("does not treat a resolve-like word in an unmapped channel as a trigger", async () => {
    const res = await routeSlackEvent(
      callbackEvent({
        type: "message",
        channel: "C_RANDOM_RESOLVE",
        user: "U9",
        text: "resolve this later maybe",
      }),
      env,
    );
    // Unmapped channel -> ignored, resolve trigger only fires inside an
    // incident's own channel.
    expect(res.action).toBe("ignored");
  });

  it("ignores messages in unmapped channels", async () => {
    const res = await routeSlackEvent(
      callbackEvent({
        type: "message",
        channel: "C_RANDOM",
        user: "U9",
        text: "just chatting",
      }),
      env,
    );
    expect(res.action).toBe("ignored");
  });

  it("ignores bot echoes and non-message events", async () => {
    const bot = await routeSlackEvent(
      callbackEvent({
        type: "message",
        channel: "C_X",
        bot_id: "B1",
        text: "declare loop",
      }),
      env,
    );
    expect(bot.action).toBe("ignored");

    // Our own app's post (bot user + our app id) is ignored even with a user.
    const own = await routeSlackEvent(
      {
        type: "event_callback",
        api_app_id: "A_OURS",
        authorizations: [{ user_id: "U_OURBOT", is_bot: true }],
        event: {
          type: "message",
          channel: "C_X",
          user: "U_OURBOT",
          bot_id: "B_OURS",
          app_id: "A_OURS",
          text: "declare loop",
        },
      } as any,
      env,
    );
    expect(own.action).toBe("ignored");

    const nonMsg = await routeSlackEvent(
      callbackEvent({ type: "reaction_added", user: "U1" }),
      env,
    );
    expect(nonMsg.action).toBe("ignored");
  });

  it("acts on a human's post made through another app (bot_id + user)", async () => {
    // Slack stamps bot_id on user-token posts from other apps (e.g. the E2E
    // persona app). Those are people, not bot echoes, and must not be dropped.
    const res = await routeSlackEvent(
      {
        type: "event_callback",
        api_app_id: "A_OURS",
        authorizations: [{ user_id: "U_OURBOT", is_bot: true }],
        event: {
          type: "app_mention",
          channel: "C_PERSONA",
          user: "U_PERSONA",
          bot_id: "B_OTHER",
          app_id: "A_OTHER",
          text: "<@U_OURBOT> declare Persona-declared incident",
        },
      } as any,
      env,
    );
    expect(res.action).toBe("declared");
  });

  it("invites the declarer and posts a pointer in the source channel", async () => {
    const res = await routeSlackEvent(
      callbackEvent({
        type: "app_mention",
        channel: "C_SOURCE",
        user: "U0DECLARER",
        text: "<@U_BOT> declare Search is slow",
      }),
      env,
    );
    expect(res.action).toBe("declared");
    expect(
      slack.invited.some((i) => i.channel === res.channelId && i.userIds.includes("U0DECLARER")),
    ).toBe(true);
    const pointer = slack.posted.find((p) => p.channel === "C_SOURCE");
    expect(pointer?.text).toContain(`<#${res.channelId}>`);
    expect(pointer?.text).toContain("<@U0DECLARER>");
  });
});
