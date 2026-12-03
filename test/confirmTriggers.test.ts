// Plain "declare …" / "resolve …" chat asks before acting (#200).
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeSlackEvent, __setRouterSlackClient } from "../src/router";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient, getResolutionRequest } from "../src/incidents/jointResolve";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { ruleClassify } from "../src/incidents/intent";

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

describe("plain declare / resolve messages ask first (#200)", () => {
  it("a chat line starting with 'declare' only prompts the sender", async () => {
    const res = await routeSlackEvent(ev({ type: "message", channel: "C_CHAT", user: "U_DEV", text: "Declare victory, the deploy went fine" }), env as any);
    expect(res.action).toBe("confirm-prompted");
    expect(await countNamed("victory, the deploy went fine")).toBe(0);
    const prompt = slack.ephemeral.at(-1)!;
    expect(prompt).toMatchObject({ channel: "C_CHAT", user: "U_DEV" });
    expect(JSON.stringify(prompt.blocks)).toContain("confirm_declare");
  });

  it("the Declare button declares, as the person who clicked", async () => {
    await click("U_DEV", "C_CHAT", "confirm_declare", "Checkout 500s via button");
    const row = await env.DB.prepare("SELECT id FROM incidents WHERE name = ?").bind("Checkout 500s via button").first<{ id: string }>();
    expect(row?.id).toBeTruthy();
  });

  it("dismiss does nothing", async () => {
    await click("U_DEV", "C_CHAT", "dismiss_trigger", "dismiss");
    expect(await countNamed("dismiss")).toBe(0);
  });

  it("'@bot declare …' still declares at once", async () => {
    const res = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Search is down" }), env as any);
    expect(res.action).toBe("declared");
    expect(await countNamed("Search is down")).toBe(1);
  });

  it("a plain 'resolve …' in the incident channel prompts; the click requests resolve with the note", async () => {
    const d = await routeSlackEvent(ev({ type: "app_mention", channel: "C_CHAT", user: "U_DEV", text: "<@U_BOT> declare Vendor slow" }), env as any);
    const res = await routeSlackEvent(ev({ type: "message", channel: d.channelId, user: "U_ENG", text: "resolve might be tricky, the vendor is slow" }), env as any);
    expect(res.action).toBe("confirm-prompted");
    expect(await getResolutionRequest(env as any, d.incidentId!)).toBeNull();

    await click("U_ENG", d.channelId!, "confirm_resolve_request", "vendor fixed it");
    const req = await getResolutionRequest(env as any, d.incidentId!);
    expect(req).toMatchObject({ requested_by: "U_ENG", note: "vendor fixed it" });
  });

  it("the keyword fallback never acts on a question", () => {
    expect(ruleClassify("<@U_BOT> is it resolved?").action).toBe("unknown");
    expect(ruleClassify("<@U_BOT> is this sev1?").action).toBe("unknown");
    expect(ruleClassify("<@U_BOT> resolve it").action).toBe("resolve");
    expect(ruleClassify("<@U_BOT> set severity to sev1").action).toBe("severity");
  });
});
