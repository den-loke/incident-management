import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setControlsSlackClient } from "../src/incidents/controls";
import { declareIncident } from "../src/incidents/commands";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { D1Db } from "../src/status/d1";

/** A signed block_actions payload for the dashboard card's overflow menu (#219). */
async function choose(channel: string, user: string, optionValue: string) {
  return send(channel, user, { action_id: "inc_dash_more", selected_option: { value: optionValue } });
}

async function send(channel: string, user: string, action: Record<string, unknown>) {
  const payload = {
    type: "block_actions",
    user: { id: user },
    channel: { id: channel },
    trigger_id: "trig_1",
    container: { type: "message", message_ts: "1.1", channel_id: channel },
    actions: [action],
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

describe("dashboard card overflow menu (#219)", () => {
  let fake: FakeSlackClient;
  let incidentId: string;
  let channel: string;
  beforeEach(async () => {
    fake = new FakeSlackClient(false);
    __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
    __setControlsSlackClient(() => fake);
    ({ incidentId } = await declareIncident(env as any, "Overflow menu incident", undefined, "sev3"));
    channel = (await new D1Db(env.DB).get<{ channel: string }>("SELECT channel FROM incident_channels WHERE incident_id = ?", [incidentId]))!.channel;
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setControlsSlackClient(undefined);
    for (const t of ["incident_updates", "incident_roles", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(incidentId).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(incidentId).run();
  });

  it("choosing Escalate or Change severity opens the same modal as the old buttons", async () => {
    expect((await choose(channel, "U1", "inc_ctl_escalate")).status).toBe(200);
    expect((await choose(channel, "U1", "inc_ctl_severity")).status).toBe(200);
    const ids = fake.openedViews.map((v) => (v.view as { callback_id?: string }).callback_id);
    expect(ids).toEqual(["inc_escalate_modal", "inc_severity_modal"]);
    expect(fake.openedViews[0].triggerId).toBe("trig_1");
  });

  it("the refused-claim button switches to Full response and takes Engineering Lead (#366)", async () => {
    await env.DB.prepare("UPDATE incidents SET routing_path = 'external' WHERE id = ?").bind(incidentId).run();
    await send(channel, "U0ENGINEER1", { action_id: "route_full_take_el", value: "internal" });
    const db = new D1Db(env.DB);
    expect((await db.get<{ routing_path: string }>("SELECT routing_path FROM incidents WHERE id = ?", [incidentId]))?.routing_path).toBe("internal");
    const el = await db.get<{ slack_user_id: string }>(
      "SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'engineering_lead'",
      [incidentId],
    );
    expect(el?.slack_user_id).toBe("U0ENGINEER1");
  });

  it("choosing the route option switches the route", async () => {
    await choose(channel, "U1", "inc_route:support");
    const row = await new D1Db(env.DB).get<{ routing_path: string }>("SELECT routing_path FROM incidents WHERE id = ?", [incidentId]);
    expect(row?.routing_path).toBe("support");
  });
});
