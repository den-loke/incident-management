import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sweepActionItemNudges } from "../src/postmortem/nudges";
import { PostmortemStore } from "../src/postmortem/store";
import { listFollowUps } from "../src/reporting/followups";
import { D1Db } from "../src/status/d1";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { __setDeps } from "../src/clients/deps";

const DAY = 86_400_000;
const wipe = async () => {
  for (const t of ["postmortem_action_items", "postmortems", "incident_channels", "incident_roles", "incident_updates", "incidents"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
};

describe("action item owners, due dates and nudges", () => {
  let fake: FakeSlackClient;
  let store: PostmortemStore;
  let itemId: string;
  beforeEach(async () => {
    fake = new FakeSlackClient(false);
    __setDeps({ slack: () => fake });
    await wipe();
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, severity, routing_path, created_at) VALUES ('INC-N1','Nudge test','resolved','sev2','internal',?)",
    ).bind(new Date().toISOString()).run();
    store = new PostmortemStore(new D1Db(env.DB));
    const pm = await store.saveDraft("INC-N1", { summary: "s", impact: "i", root_cause: "r", contributing_factors: "c", action_items: ["Add a runbook"] });
    itemId = pm.action_items[0].id;
  });
  afterEach(async () => {
    __setDeps({ slack: undefined });
    await wipe();
  });

  it("nudges the owner once an item is overdue, then backs off and stops after three", async () => {
    const t0 = Date.now();
    await store.setActionItemOwnerDue(itemId, { owner_slack_id: "U123ABC", due_at: new Date(t0 - DAY).toISOString() });
    expect((await sweepActionItemNudges(env, new Date(t0))).nudged).toBe(1);
    expect(fake.posted.at(-1)?.channel).toBe("U123ABC");
    expect(fake.posted.at(-1)?.text).toContain("overdue by 1 day");
    // Within the 3-day gap: quiet.
    expect((await sweepActionItemNudges(env, new Date(t0 + DAY))).nudged).toBe(0);
    expect((await sweepActionItemNudges(env, new Date(t0 + 3 * DAY + 1000))).nudged).toBe(1);
    expect((await sweepActionItemNudges(env, new Date(t0 + 6 * DAY + 2000))).nudged).toBe(1);
    expect((await sweepActionItemNudges(env, new Date(t0 + 20 * DAY))).nudged).toBe(0);
  });

  it("skips done items, future due dates and items with no Slack owner", async () => {
    const past = new Date(Date.now() - DAY).toISOString();
    await store.setActionItemOwnerDue(itemId, { due_at: past });
    expect((await sweepActionItemNudges(env)).nudged).toBe(0); // no owner
    await store.setActionItemOwnerDue(itemId, { owner_slack_id: "U123ABC", due_at: new Date(Date.now() + DAY).toISOString() });
    expect((await sweepActionItemNudges(env)).nudged).toBe(0); // not due yet
    await store.setActionItemOwnerDue(itemId, { due_at: past });
    await store.setActionItemDone(itemId, true);
    expect((await sweepActionItemNudges(env)).nudged).toBe(0); // done
  });

  it("keeps owner and due date when the post-mortem text is re-saved", async () => {
    await store.setActionItemOwnerDue(itemId, { owner_slack_id: "U123ABC", due_at: "2030-01-01T00:00:00.000Z" });
    const pm = await store.saveDraft("INC-N1", { summary: "s2", impact: "i", root_cause: "r", contributing_factors: "c", action_items: ["Add a runbook", "New item"] });
    const kept = pm.action_items.find((a) => a.description === "Add a runbook");
    expect(kept?.owner_slack_id).toBe("U123ABC");
    expect(kept?.due_at).toBe("2030-01-01T00:00:00.000Z");
    expect(pm.action_items.find((a) => a.description === "New item")?.owner_slack_id).toBeNull();
  });

  it("reports overdue on the follow-ups list", async () => {
    await store.setActionItemOwnerDue(itemId, { due_at: new Date(Date.now() - DAY).toISOString() });
    const [f] = await listFollowUps(new D1Db(env.DB));
    expect(f.overdue).toBe(true);
    await store.setActionItemOwnerDue(itemId, { due_at: new Date(Date.now() + DAY).toISOString() });
    expect((await listFollowUps(new D1Db(env.DB)))[0].overdue).toBe(false);
  });

  it("returns false for an unknown item", async () => {
    expect(await store.setActionItemOwnerDue("nope", { owner: "x" })).toBe(false);
  });
});
