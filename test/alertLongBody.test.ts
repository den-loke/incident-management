import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SLACK_ALERT_DESCRIPTION, slackAlertDescription, type AlertRow } from "../src/oncall/alerts";
import { __setNotifierSlackClient, notifyAlertRouted, pageViaSlack } from "../src/oncall/notifier";
import { FakeSlackClient } from "../src/clients/fakeSlack";

/** Refuses a section block over 3,000 characters, like Slack does (#408). */
class StrictSlack extends FakeSlackClient {
  override async postBlocks(channel: string, text: string, blocks: unknown[]): Promise<string> {
    for (const b of blocks as { type: string; text?: { text: string } }[]) {
      if (b.type === "section" && (b.text?.text.length ?? 0) > 3000) throw new Error("invalid_blocks");
    }
    return super.postBlocks(channel, text, blocks);
  }
}

function alert(body: string, over: Partial<AlertRow> = {}): AlertRow {
  return {
    id: "alert_longbody_test",
    source: "test",
    dedup_key: "test_longbody",
    title: "Disk full on db-1",
    body,
    severity: "sev2",
    status: "firing",
    incident_id: null,
    route: "internal",
    received_at: new Date().toISOString(),
    ...over,
  };
}

function sectionText(blocks: unknown[]): string {
  return (blocks[0] as { text: { text: string } }).text.text;
}

describe("slackAlertDescription (#408)", () => {
  it("leaves a short description as it was, escaped", () => {
    expect(slackAlertDescription("a < b & c")).toBe("a &lt; b &amp; c");
    expect(slackAlertDescription(null)).toBe("");
  });
  it("caps a long description with an ellipsis", () => {
    const d = slackAlertDescription("x".repeat(5000));
    expect(Array.from(d).length).toBe(MAX_SLACK_ALERT_DESCRIPTION);
    expect(d.endsWith("…")).toBe(true);
  });
  it("counts escaping toward the cap and never cuts an entity in half", () => {
    const d = slackAlertDescription("&".repeat(3000));
    expect(Array.from(d).length).toBeLessThanOrEqual(MAX_SLACK_ALERT_DESCRIPTION);
    expect(d).toMatch(/^(&amp;)+…$/);
  });
});

describe("long alert bodies still reach Slack (#408)", () => {
  afterEach(async () => {
    __setNotifierSlackClient(undefined);
    delete (env as any).ONCALL_FALLBACK_CHANNEL;
    await env.DB.prepare("DELETE FROM oncall_alert_messages WHERE alert_id = ?").bind("alert_longbody_test").run();
  });

  it("posts the on-call page for a 5,000-character body", async () => {
    const fake = new StrictSlack();
    __setNotifierSlackClient(() => fake);
    const r = await pageViaSlack(env, "C_longbody", alert("trace line\n".repeat(500)), 1, null);
    expect(r.ok).toBe(true);
    const text = sectionText(fake.postedBlocks[0].blocks);
    expect(text.length).toBeLessThan(3000);
    expect(text).toContain("…");
  });

  it("posts the drill page for a 5,000-character body", async () => {
    const fake = new StrictSlack();
    __setNotifierSlackClient(() => fake);
    const r = await pageViaSlack(env, "C_longbody", alert("y".repeat(5000), { is_drill: 1 }), 1, null);
    expect(r.ok).toBe(true);
    expect(sectionText(fake.postedBlocks[0].blocks).length).toBeLessThan(3000);
  });

  it("posts the upstream/partner notice for a 5,000-character body", async () => {
    const fake = new StrictSlack();
    __setNotifierSlackClient(() => fake);
    (env as any).ONCALL_FALLBACK_CHANNEL = "C_longbody_fallback";
    await notifyAlertRouted(env, alert("z".repeat(5000), { route: "external" }));
    expect(fake.postedBlocks).toHaveLength(1);
    expect(sectionText(fake.postedBlocks[0].blocks).length).toBeLessThan(3000);
  });
});
