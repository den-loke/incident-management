import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import {
  declareModalView,
  refreshDeclareModal,
  DECLARE_SEV_ACTION,
  DECLARE_SEV_GUIDE_BLOCK,
  __setStakeholderSlackClient,
} from "../src/stakeholders/service";
import { severityGuide } from "../src/status/severityDefinitions";
import { SEV_SELECT_ACTION, SEV_GUIDE_BLOCK, severityModalView, __setControlsSlackClient } from "../src/incidents/controls";
import { configureSeverityScheme } from "../src/status/severityScheme";
import type { Env } from "../src/env";

// Declare modal: severity as radio buttons with one short line each, and one
// or two lines for the selected tier only, following the pick (#582).
const E = env as unknown as Env;
const SIGNING = "e2e-signing-secret"; // vitest.config.ts

async function sign(raw: string, ts: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SIGNING), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`));
  return `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

type Block = { type: string; block_id?: string; element?: any; elements?: any[]; dispatch_action?: boolean };
const blocksOf = (v: unknown) => (v as { blocks: Block[] }).blocks;
const radioOf = (v: unknown) => blocksOf(v).find((b) => b.element?.type === "radio_buttons")!;
const guideOf = (v: unknown) => blocksOf(v).find((b) => b.block_id === DECLARE_SEV_GUIDE_BLOCK)!.elements![0].text as string;

describe("declare modal severity radio buttons (#582)", () => {
  let slack: FakeSlackClient;
  beforeEach(() => {
    slack = new FakeSlackClient();
    __setStakeholderSlackClient(() => slack);
  });
  afterEach(() => {
    __setStakeholderSlackClient(undefined);
    configureSeverityScheme({});
  });

  it("P0–P3: four radio options, one short line each, the guide for the selected tier only", () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    const view = declareModalView(true);
    const radio = radioOf(view);
    expect(radio.dispatch_action).toBe(true);
    expect(radio.element.options.map((o: any) => o.text.text)).toEqual([
      "P0 · Major · Engineering", "P1 · Partial · Engineering", "P2 · Minor · Support", "P3 · Low · Support",
    ]);
    for (const o of radio.element.options) {
      expect(o.text.text.length).toBeLessThanOrEqual(75);
      expect(o.description.text.length).toBeLessThanOrEqual(75);
    }
    expect(radio.element.options).toContainEqual(radio.element.initial_option);
    expect(radio.element.initial_option.value).toBe("sev2");
    expect(guideOf(view)).toBe(severityGuide("sev2"));
    expect(guideOf(view)).toMatch(/^\*P1 · Partial:\* Engineering and Support both lead\.\nUp to P0 if .+ Down to P2 if .+\.$/);
    // No per-tier paragraphs and no routing criteria block any more.
    expect(blocksOf(view).filter((b) => b.type === "context").length).toBe(2); // drill notice + guide
    expect(JSON.stringify(view)).not.toMatch(/\bSEV ?[1-4]\b/);
    // Each tier's guide: who leads, and the neighbours that exist.
    expect(severityGuide("sev1")).not.toContain("Up to");
    expect(severityGuide("sev4")).not.toContain("Down to");
    expect(severityGuide("sev3")).toContain("Down to P3");
    for (const s of ["sev1", "sev2", "sev3", "sev4"] as const) expect(severityGuide(s).split("\n").length).toBeLessThanOrEqual(2);
  });

  it("SEV scheme: three options and SEV codes; SEV3 has no lower tier", () => {
    const view = declareModalView(false, "sev3");
    expect(radioOf(view).element.options.map((o: any) => o.value)).toEqual(["sev1", "sev2", "sev3"]);
    expect(guideOf(view)).toContain("Up to SEV2");
    expect(guideOf(view)).not.toContain("Down to");
  });

  it("a pick rebuilds the open modal with that tier's guide, same ids, guarded by hash", async () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    const open = declareModalView(true) as { private_metadata: string };
    const payload = {
      type: "block_actions",
      user: { id: "URADIO01" },
      view: { id: "V123", hash: "h1", private_metadata: open.private_metadata },
      actions: [{ action_id: DECLARE_SEV_ACTION, selected_option: { value: "sev1" } }],
    };
    const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const ctx = createExecutionContext();
    const res = await handleSlackInteractivity(
      new Request("https://x/slack/interactivity", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": await sign(raw, ts) },
        body: raw,
      }),
      E,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(slack.updatedViews).toHaveLength(1);
    const { viewId, view, hash } = slack.updatedViews[0];
    expect([viewId, hash]).toEqual(["V123", "h1"]);
    expect(radioOf(view).element.initial_option.value).toBe("sev1");
    expect(guideOf(view)).toBe(severityGuide("sev1"));
    // Still the drill modal (from private_metadata), with the same block ids so Slack keeps typed input.
    expect((view as any).title.text).toBe("Start a drill");
    expect(blocksOf(view).map((b) => b.block_id)).toEqual(blocksOf(declareModalView(true)).map((b) => b.block_id));
  });

  it("ignores a pick without a view or with an unknown tier", async () => {
    expect(await refreshDeclareModal(E, undefined, "sev1")).toBe(false);
    expect(await refreshDeclareModal(E, { id: "V1" }, "sev9")).toBe(false);
    expect(slack.updatedViews).toHaveLength(0);
  });

  it("Change severity uses the same picker: current severity on top, nothing preselected, guide follows the pick (#612)", async () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    __setControlsSlackClient(() => slack);
    try {
      const incidentId = "INC-RADIO-SEV";
      await env.DB.prepare("INSERT OR REPLACE INTO incidents (id, name, status, severity, routing_path, created_at) VALUES (?, 'Change severity radios', 'investigating', 'sev2', 'internal', ?)").bind(incidentId, new Date().toISOString()).run();
      const open = severityModalView(incidentId, "sev2");
      const radio = radioOf(open);
      expect(radio.dispatch_action).toBe(true);
      expect(radio.element.initial_option).toBeUndefined();
      expect(radio.element.options.map((o: any) => o.text.text)).toEqual(radioOf(declareModalView(true)).element.options.map((o: any) => o.text.text));
      expect(JSON.stringify(open)).toContain("Currently *P1 · Partial*.");
      expect(blocksOf(open).find((b) => b.block_id === SEV_GUIDE_BLOCK)!.elements![0].text).toMatch(/^Pick a severity/);
      for (const o of radio.element.options) expect(o.description.text.length).toBeLessThanOrEqual(75);

      const payload = {
        type: "block_actions",
        user: { id: "URADIO02" },
        view: { id: "V456", hash: "h2", private_metadata: incidentId },
        actions: [{ action_id: SEV_SELECT_ACTION, selected_option: { value: "sev1" } }],
      };
      const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
      const ts = String(Math.floor(Date.now() / 1000));
      const ctx = createExecutionContext();
      await handleSlackInteractivity(
        new Request("https://x/slack/interactivity", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": await sign(raw, ts) },
          body: raw,
        }),
        E,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      const upd = slack.updatedViews.at(-1)!;
      expect([upd.viewId, upd.hash]).toEqual(["V456", "h2"]);
      expect(radioOf(upd.view).element.initial_option.value).toBe("sev1");
      expect(blocksOf(upd.view).find((b) => b.block_id === SEV_GUIDE_BLOCK)!.elements![0].text).toBe(severityGuide("sev1"));
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(incidentId).run();
    } finally {
      __setControlsSlackClient(undefined);
    }
  });
});
