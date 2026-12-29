// Plain "declare …" / "resolve …" chat asks before acting (#200).
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeSlackEvent, __setRouterSlackClient } from "../src/slack/eventRouter";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient, getResolutionRequest } from "../src/incidents/jointResolve";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { isCancelResolveCommand, ruleClassify } from "../src/incidents/intent";

let slack: FakeSlackClient;
beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setJointResolveSlackClient(() => slack);
  __setStakeholderSlackClient(() => slack);
  __setDeclareSlackClient(() => slack);
  __setRouterSlackClient(() => slack);
});
afterEach(async () => {
  // Let background writes (pointer posts, message log) land before cleanup, so
  // nothing that references an incident is left for later test files.
  await new Promise((r) => setTimeout(r, 50));
  for (const t of ["incident_resolution_requests", "incident_roles", "incident_updates", "incident_messages", "incident_suggestions", "incident_external_links", "postmortems", "incident_channels", "audit_log", "incidents"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  __resetIncidentClientOverrides();
  __setJointResolveSlackClient(undefined);
  __setStakeholderSlackClient(undefined);
  __setDeclareSlackClient(undefined);
  __setRouterSlackClient(undefined);
});

const ev = (event: Record<string, unknown>) => ({ type: "event_callback", event }) as Parameters<typeof routeSlackEvent>[0];

async function click(user: string, channel: string, action_id: string, value?: string): Promise<void> {
  const payload = { type: "block_actions", user: { id: user }, channel: { id: channel }, actions: [{ action_id, value }] };
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SLACK_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`));
  const sig = `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const ctx = createExecutionContext();
  await handleSlackInteractivity(
    new Request("https://example.com/slack/interactivity", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
      body: raw,
    }),
    env as any,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}

const countNamed = async (name: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS c FROM incidents WHERE name = ?").bind(name).first<{ c: number }>())!.c;

describe("chat never acts on an incident by itself (#200)", () => {
  it("outside incident channels, plain chat is ignored, even 'declare an incident'", async () => {
    for (const text of ["Declare victory, the deploy went fine", "we should declare an incident for checkout"]) {
      const res = await routeSlackEvent(ev({ type: "message", channel: "C_CHAT", user: "U_DEV", text }), env as any);
      expect(res.action).toBe("ignored");
    }
    expect(slack.ephemeral).toHaveLength(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM incidents").first<{ c: number }>())!.c).toBe(0);
  });

  it("'@bot declare …' declares at once", async () => {
    const res = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Search is down" }), env as any);
    expect(res.action).toBe("declared");
    expect(await countNamed("Search is down")).toBe(1);
  });

  it("declaring from inside an incident channel says you're already in one", async () => {
    const d = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Vendor slow" }), env as any);
    for (const e of [
      { type: "app_mention", text: "<@U_BOT> declare Another thing" },
      { type: "message", text: "should we declare an incident for this too?" },
    ]) {
      const res = await routeSlackEvent(ev({ ...e, channel: d.channelId, user: "U_ENG" }), env as any);
      expect(res.action).toBe("ignored");
      expect(slack.ephemeral.at(-1)?.text).toContain(`already in ${d.incidentId}`);
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM incidents").first<{ c: number }>())!.c).toBe(1);
  });

  it("declaring from a resolved incident's channel says it is resolved and where to declare (#445)", async () => {
    const d = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Vendor slow resolved" }), env as any);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(d.incidentId).run();
    const res = await routeSlackEvent(ev({ type: "app_mention", channel: d.channelId, user: "U_ENG", text: "<@U_BOT> declare $0 orders again" }), env as any);
    expect(res.action).toBe("ignored");
    const text = slack.ephemeral.at(-1)?.text ?? "";
    expect(text).toContain(`${d.incidentId} is resolved`);
    expect(text).toContain(`mention ${d.incidentId}`);
    expect(text).not.toContain("already in");
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM incidents").first<{ c: number }>())!.c).toBe(1);
  });

  it("in an incident channel, 'resolve' without 'incident' is just chat", async () => {
    const d = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Vendor slow 2" }), env as any);
    const res = await routeSlackEvent(ev({ type: "message", channel: d.channelId, user: "U_ENG", text: "resolve might be tricky, the vendor is slow" }), env as any);
    expect(res.action).toBe("routed");
    expect(await getResolutionRequest(env as any, d.incidentId!)).toBeNull();
  });

  it("'… resolve the incident …' prompts; the click requests resolve with the note", async () => {
    const d = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Vendor slow 3" }), env as any);
    const res = await routeSlackEvent(ev({ type: "message", channel: d.channelId, user: "U_ENG", text: "I think we can resolve the incident: vendor fixed it" }), env as any);
    expect(res.action).toBe("confirm-prompted");
    expect(await getResolutionRequest(env as any, d.incidentId!)).toBeNull();
    const prompt = slack.ephemeral.at(-1)!;
    expect(prompt.user).toBe("U_ENG");
    expect(JSON.stringify(prompt.blocks)).toContain("vendor fixed it");

    await click("U_ENG", d.channelId!, "confirm_resolve_request", "vendor fixed it");
    expect(await getResolutionRequest(env as any, d.incidentId!)).toMatchObject({ requested_by: "U_ENG", note: "vendor fixed it" });
  });

  it("'@bot cancel the resolve' drops a pending request instead of offering an update (#722)", async () => {
    const d = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Vendor slow 7" }), env as any);
    await click("U_ENG", d.channelId!, "confirm_resolve_request", "vendor fixed it");
    expect(await getResolutionRequest(env as any, d.incidentId!)).not.toBeNull();
    const res = await routeSlackEvent(ev({ type: "app_mention", channel: d.channelId, user: "U_SUP", text: "<@U_BOT> cancel the resolve, it's not fixed", ts: "1.1" }), env as any);
    expect(res.intent).toBe("cancel-resolve");
    expect(await getResolutionRequest(env as any, d.incidentId!)).toBeNull();
    // Nothing pending now: says so, changes nothing.
    const again = await routeSlackEvent(ev({ type: "app_mention", channel: d.channelId, user: "U_SUP", text: "<@U_BOT> don't resolve, cancel that", ts: "1.2" }), env as any);
    expect(again.intent).toBe("cancel-resolve");
    expect(slack.posted.at(-1)!.text).toContain("no resolve request");
  });

  it("isCancelResolveCommand matches cancels, not questions or plain updates", () => {
    expect(isCancelResolveCommand("<@U_BOT> cancel the resolve request")).toBe(true);
    expect(isCancelResolveCommand("<@U_BOT> don't resolve yet")).toBe(true);
    expect(isCancelResolveCommand("<@U_BOT> can we cancel the resolve?")).toBe(false);
    expect(isCancelResolveCommand("<@U_BOT> we should resolve soon")).toBe(false);
  });

  it("dismiss does nothing", async () => {
    const d = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Vendor slow 4" }), env as any);
    await click("U_ENG", d.channelId!, "dismiss_trigger", "dismiss");
    expect(await getResolutionRequest(env as any, d.incidentId!)).toBeNull();
  });

  it("the keyword fallback never acts on a question", () => {
    expect(ruleClassify("<@U_BOT> is it resolved?").action).toBe("unknown");
    expect(ruleClassify("<@U_BOT> is this sev1?").action).toBe("unknown");
    expect(ruleClassify("<@U_BOT> resolve it").action).toBe("resolve");
    expect(ruleClassify("<@U_BOT> set severity to sev1").action).toBe("severity");
  });
});
