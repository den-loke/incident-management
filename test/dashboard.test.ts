import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { D1Db } from "../src/status/d1";
import { postIncidentUpdate, resolveIncident, latestUpdateParts, statusChangeNotice } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { setSeverity } from "../src/incidents/severity";
import { claimRole } from "../src/roles/service";
import {
  __setDashboardSlackClient,
  dashboardBlocks,
  topicText,
  TOPIC_MAX,
  type DashboardState,
} from "../src/incidents/dashboard";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import { __setControlsSlackClient } from "../src/incidents/controls";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

function wire(fake: FakeSlackClient) {
  __setDashboardSlackClient(() => fake);
  __setControlsSlackClient(() => fake);
  __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
  __setRolesSlackClient(() => fake);
  __setStakeholderSlackClient(() => fake);
  __setJointResolveSlackClient(() => fake);
}
function unwire() {
  __setDashboardSlackClient(undefined);
  __setControlsSlackClient(undefined);
  __resetIncidentClientOverrides();
  __setRolesSlackClient(undefined);
  __setStakeholderSlackClient(undefined);
  __setJointResolveSlackClient(undefined);
}

async function dashTs(incidentId: string): Promise<string | null> {
  const row = await new D1Db(env.DB).get<{ dashboard_ts: string | null }>(
    "SELECT dashboard_ts FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return row?.dashboard_ts ?? null;
}

describe("sticky incident dashboard", () => {
  let fake: FakeSlackClient;
  beforeEach(() => {
    fake = new FakeSlackClient(false);
    wire(fake);
  });
  afterEach(async () => {
    unwire();
    for (const t of [
      "incident_resolution_requests",
      "incident_updates",
      "incident_roles",
      "incidents",
      "incident_channels",
    ]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  it("a resolved card leaves off the last automatic summary (#608)", async () => {
    const { incidentId } = await declareIncident(env, "Top-ups delayed");
    await env.DB.prepare("UPDATE incidents SET current_summary = 'We are investigating top-up delays.' WHERE id = ?").bind(incidentId).run();
    const ts = (await dashTs(incidentId))!;
    const card = () => JSON.stringify(fake.updated.filter((u) => u.ts === ts).at(-1)?.blocks);
    await postIncidentUpdate(env, incidentId, "Found the cause", "identified");
    expect(card()).toContain("We are investigating top-up delays.");
    await resolveIncident(env, incidentId, "Rolled back");
    expect(card()).toContain("esolved");
    expect(card()).not.toContain("We are investigating top-up delays.");
  });

  it("declare posts ONE dashboard, pins it, and stores its ts", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Checkout down");

    const dash = fake.postedBlocks.filter((b) => b.channel === channelId);
    // Exactly one Block Kit message on the channel — the unified dashboard,
    // not a separate roles panel + controls panel.
    expect(dash).toHaveLength(1);
    const ts = dash[0].ts;

    // It is pinned.
    expect(fake.pinned.some((p) => p.channel === channelId && p.ts === ts)).toBe(true);
    // Its ts is stored for later in-place edits.
    expect(await dashTs(incidentId)).toBe(ts);
    // It carries a header naming the incident.
    const header = (dash[0].blocks as any[]).find((b) => b.type === "header");
    expect(header.text.text).toContain(incidentId);
    expect(header.text.text).toContain("Checkout down");
  });

  it("a pin failure (e.g. no pins:write) still stores the ts and updates in place, not re-posts", async () => {
    // Simulate a workspace where pins.add fails (missing scope): pin() throws.
    class NoPinSlack extends FakeSlackClient {
      async pin(): Promise<void> {
        throw new Error("slack pins.add failed: missing_scope");
      }
    }
    const noPin = new NoPinSlack(false);
    wire(noPin);

    const { incidentId, channelId } = await declareIncident(env as any, "No pin scope");
    // Despite the pin throwing, the ts MUST be persisted (regression: it used to
    // be stored AFTER the pin, so a pin failure stranded it null → re-posts).
    const ts = await dashTs(incidentId);
    expect(ts).toBeTruthy();

    // A later change edits that same message in place — no second card posted.
    const postsBefore = noPin.postedBlocks.filter((b) => b.channel === channelId).length;
    noPin.updated.length = 0;
    await postIncidentUpdate(env as any, incidentId, "poke", "identified");
    expect(noPin.postedBlocks.filter((b) => b.channel === channelId).length).toBe(postsBefore);
    expect(noPin.updated.some((u) => u.channel === channelId && u.ts === ts)).toBe(true);
  });

  it("a status change edits the pinned card in place (no new panel)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "DB latency");
    const beforePosts = fake.postedBlocks.filter((b) => b.channel === channelId).length;
    fake.updated.length = 0;

    await postIncidentUpdate(env as any, incidentId, "Found the cause", "identified");

    // No additional Block Kit panel posted…
    expect(fake.postedBlocks.filter((b) => b.channel === channelId).length).toBe(beforePosts);
    // …the pinned message was edited instead, and now shows Identified.
    const ts = await dashTs(incidentId);
    const edit = fake.updated.find((u) => u.channel === channelId && u.ts === ts);
    expect(edit).toBeTruthy();
    expect(edit!.text).toContain("Identified");
  });

  it("a severity change edits the pinned card in place", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Payments flaky");
    fake.updated.length = 0;

    await setSeverity(env as any, incidentId, "sev1");

    const ts = await dashTs(incidentId);
    const edit = fake.updated.find((u) => u.channel === channelId && u.ts === ts);
    expect(edit).toBeTruthy();
    expect(edit!.text).toContain("SEV1");
  });

  it("a role claim edits the pinned card in place (holder shown)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Auth outage");
    fake.updated.length = 0;

    await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_ENG");

    const ts = await dashTs(incidentId);
    const edit = fake.updated.find((u) => u.channel === channelId && u.ts === ts);
    expect(edit).toBeTruthy();
    expect(edit!.text).toContain("<@U_ENG>");
  });

  it("taking a role someone holds says so in the channel and on the timeline (#145)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Queue backlog");
    const first = await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_SUPPORT");
    expect(first).toEqual({ kind: "claimed" });
    // A first claim stays quiet in the channel (the card shows it).
    expect(fake.posted.some((p) => p.text.includes("took over"))).toBe(false);

    const second = await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_ENG");
    expect(second).toEqual({ kind: "takeover", previous: "U_SUPPORT" });
    const line = fake.posted.find((p) => p.channel === channelId && p.text.includes("took over"));
    expect(line?.text).toContain("<@U_ENG> took over *Engineering Lead* from <@U_SUPPORT>");

    const updates = await env.DB.prepare(
      "SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE '%handed over%'",
    ).bind(incidentId).all<{ body: string }>();
    expect(updates.results).toHaveLength(1);
    expect(updates.results[0].body).toBe("Engineering Lead handed over from <@U_SUPPORT> to <@U_ENG>.");

    const holder = await env.DB.prepare(
      "SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'engineering_lead'",
    ).bind(incidentId).first<{ slack_user_id: string }>();
    expect(holder?.slack_user_id).toBe("U_ENG");
  });

  it("re-claiming a role you already hold is a no-op (no edit, no line)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Slow search");
    await claimRole(env as any, incidentId, channelId, "customer_support_lead", "U_SUP");
    fake.updated.length = 0;
    const postedBefore = fake.posted.length;

    const again = await claimRole(env as any, incidentId, channelId, "customer_support_lead", "U_SUP");
    expect(again).toEqual({ kind: "unchanged" });
    expect(fake.updated).toHaveLength(0);
    expect(fake.posted.length).toBe(postedBefore);
  });

  it("two simultaneous takeovers each name the holder they replaced", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Login loop");
    await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_A");
    const [b, c] = await Promise.all([
      claimRole(env as any, incidentId, channelId, "engineering_lead", "U_B"),
      claimRole(env as any, incidentId, channelId, "engineering_lead", "U_C"),
    ]);
    const prevs = [b, c].map((o) => (o.kind === "takeover" ? o.previous : o.kind)).sort();
    // One replaced U_A; the other replaced whoever won first — never both "from U_A".
    expect(prevs.filter((p) => p === "U_A")).toHaveLength(1);
  });

  it("resolve edits the card to Resolved and drops the action buttons", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Cache miss storm");
    fake.updated.length = 0;

    await resolveIncident(env as any, incidentId, "All good");

    const ts = await dashTs(incidentId);
    const edit = fake.updated.find((u) => u.channel === channelId && u.ts === ts);
    expect(edit).toBeTruthy();
    expect(edit!.text).toContain("Resolved");
    // No actions blocks on a resolved card.
    const hasActions = (edit!.blocks as any[]).some((b) => b.type === "actions");
    expect(hasActions).toBe(false);
  });

  it("shows affected components on the card only when some are set, and refreshes when they change (#281)", async () => {
    const base: DashboardState = { incidentId: "INC-1", name: "T", status: "investigating", severity: "sev2", routingPath: "internal", holders: {} };
    const fieldsOf = (st: DashboardState) => ((dashboardBlocks(st) as any[]).find((b) => b.type === "section" && b.fields).fields as any[]).map((f) => f.text);
    expect(fieldsOf(base).join("|")).not.toContain("Affected components");
    expect(fieldsOf({ ...base, components: ["Ordering", "Loyalty"] }).join("|")).toContain("*Affected components*\nOrdering, Loyalty");

    const { incidentId } = await declareIncident(env as any, "Comp card");
    fake.updated.length = 0;
    const { setIncidentComponents } = await import("../src/incidents/incidentComponents");
    await setIncidentComponents(env as any, incidentId, ["cmp_ordering"]);
    const edit = fake.updated.at(-1);
    expect(JSON.stringify(edit?.blocks)).toContain("Affected components");
  });

  it("dashboardBlocks renders roles + control buttons for an active incident", () => {
    const state: DashboardState = {
      incidentId: "INC-1",
      name: "Test",
      status: "investigating",
      severity: "sev3",
      routingPath: "internal",
      holders: { engineering_lead: "U_A" },
    };
    const blocks = dashboardBlocks(state) as any[];
    const actionBlocks = blocks.filter((b) => b.type === "actions");
    // One roles action block + one controls action block.
    expect(actionBlocks).toHaveLength(2);
    const rolesBlock = actionBlocks.find((b) => b.block_id === "inc_dash_roles");
    const controlsBlock = actionBlocks.find((b) => b.block_id === "inc_dash_controls");
    expect(rolesBlock.elements.length).toBe(2); // two roles internally
    // Six buttons (Escalate and Change severity out of the menu, #582; Page
    // on-call beside Escalate, #641) plus an overflow menu with the route
    // switch and Force close (#219).
    expect(controlsBlock.elements.map((e: any) => e.text?.text ?? e.type)).toEqual([
      "Post update", "Change status", "Escalate", "Page on-call", "Change severity", "Request resolve", "overflow",
    ]);
    expect(controlsBlock.elements.find((e: any) => e.text?.text === "Request resolve").style).toBe("primary");
    const more = controlsBlock.elements.find((e: any) => e.type === "overflow");
    expect(more.options.map((o: any) => o.value)).toEqual(["inc_route:support", "inc_ctl_force_close"]);
  });

  it("external routing shows only the Customer Support Lead role", () => {
    const blocks = dashboardBlocks({
      incidentId: "INC-2",
      name: "Partner outage",
      status: "investigating",
      severity: "sev3",
      routingPath: "external",
      holders: {},
    }) as any[];
    const rolesBlock = blocks
      .filter((b) => b.type === "actions")
      .find((b) => b.block_id === "inc_dash_roles");
    expect(rolesBlock.elements.length).toBe(1);
  });
});

describe("channel topic: live status in the channel header", () => {
  let fake: FakeSlackClient;
  beforeEach(() => {
    fake = new FakeSlackClient(false);
    wire(fake);
  });
  afterEach(async () => {
    unwire();
    // Only this block's incidents (all titled "Topic: …").
    const ids = "SELECT id FROM incidents WHERE name LIKE 'Topic: %'";
    for (const t of ["incident_resolution_requests", "incident_updates", "incident_roles", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id IN (${ids})`).run();
    }
    await env.DB.prepare(`DELETE FROM incidents WHERE id IN (${ids})`).run();
  });

  it("is set on declare and follows status, severity, a lead and the latest update", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Topic: points expiry early");
    expect(fake.topics.get(channelId)).toMatch(/^:mag: Investigating · SEV\d · Eng: unassigned · Support: unassigned/);

    await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_TOPIC_ENG");
    expect(fake.topics.get(channelId)).toContain("Eng: <@U_TOPIC_ENG>");

    await setSeverity(env as any, incidentId, "sev1");
    await postIncidentUpdate(env as any, incidentId, "Rolled back the expiry cron", "identified");
    const topic = fake.topics.get(channelId)!;
    expect(topic).toMatch(/^:wrench: Identified · SEV1 · /);
    // The latest update isn't in the topic (#592): it's on the pinned card.
    expect(topic).not.toContain("Rolled back the expiry cron");
    expect(topic).not.toContain("Latest:");
    expect(topic.length).toBeLessThanOrEqual(TOPIC_MAX);

    await resolveIncident(env as any, incidentId, "All good");
    expect(fake.topics.get(channelId)).toMatch(/^:white_check_mark: Resolved · SEV1/);
  });

  it("is not set again when nothing in it changed (each change posts a line in the channel)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Topic: unchanged");
    const before = fake.topicSets.filter((t) => t.channel === channelId).length;
    // Components don't appear in the topic: the card refreshes, the topic stays.
    const { refreshDashboard } = await import("../src/incidents/dashboard");
    await refreshDashboard(env as any, incidentId);
    await refreshDashboard(env as any, incidentId);
    expect(fake.topicSets.filter((t) => t.channel === channelId).length).toBe(before);
  });

  it("posting updates without a status change never sets the topic again (#592)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Topic: updates");
    await postIncidentUpdate(env as any, incidentId, "Looking at the logs", "identified");
    const before = fake.topicSets.filter((t) => t.channel === channelId).length;
    // Human updates and an auto-summary-style update (same path as MCP post_update and the 15-minute summary).
    await postIncidentUpdate(env as any, incidentId, "Found the bad deploy");
    await postIncidentUpdate(env as any, incidentId, "Rolling back now", "identified");
    await postIncidentUpdate(env as any, incidentId, "Summary: rollback in progress, errors falling");
    expect(fake.topicSets.filter((t) => t.channel === channelId).length).toBe(before);
    expect(fake.topics.get(channelId)).not.toMatch(/Latest|Found the bad deploy|Rolling back|Summary/);
  });

  it("a topic failure never breaks the card", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Topic: failing");
    fake.setTopic = async () => {
      throw new Error("slack conversations.setTopic failed: missing_scope");
    };
    fake.updated.length = 0;
    await setSeverity(env as any, incidentId, "sev1");
    const ts = await dashTs(incidentId);
    expect(fake.updated.find((u) => u.channel === channelId && u.ts === ts)?.text).toContain("SEV1");
  });
});

describe("topicText", () => {
  const base: DashboardState = {
    incidentId: "INC-7",
    name: "Points missing",
    status: "identified",
    severity: "sev2",
    routingPath: "internal",
    holders: { engineering_lead: "U1" },
    regions: [],
  };
  it("leaves the latest update out, so an update doesn't change the topic (#592)", () => {
    const without = topicText(base);
    const t = topicText({ ...base, latestUpdate: { text: "Line one\n\nLine two <!channel>" } });
    expect(t).toBe(without);
    expect(t).toBe(":wrench: Identified · SEV2 · Eng: <@U1> · Support: unassigned · All regions");
    expect(t.length).toBeLessThanOrEqual(TOPIC_MAX);
  });
  it("support-only incidents show only the Support lead", () => {
    const t = topicText({ ...base, severity: "sev3", routingPath: "external", holders: {} });
    expect(t).not.toContain("Eng:");
    expect(t).toContain("Support: unassigned");
  });
  it("resolved links to the incident page when the app URL is known", () => {
    const t = topicText({ ...base, status: "resolved", appBaseUrl: "https://example.test/" });
    expect(t).toBe(":white_check_mark: Resolved · SEV2 · Details and post-mortem: https://example.test/incidents/INC-7");
  });
  it("a force-closed incident's link doesn't promise a post-mortem (#573)", () => {
    const t = topicText({ ...base, status: "resolved", severity: "sev3", forceClosed: true, appBaseUrl: "https://example.test/" });
    expect(t).toBe(":no_entry_sign: Force closed · SEV3 · Details: https://example.test/incidents/INC-7");
  });
});

describe("pinned card latest update (#224)", () => {
  const base: DashboardState = {
    incidentId: "INC-1",
    name: "Points missing",
    status: "monitoring",
    severity: "sev1",
    routingPath: "internal",
    holders: {},
  };
  it("shows no latest-update block when there is none", () => {
    expect(JSON.stringify(dashboardBlocks(base))).not.toContain("Latest update");
  });
  it("shows the text, author and a localised time", () => {
    const json = JSON.stringify(
      dashboardBlocks({ ...base, latestUpdate: { text: "4.17 is live", by: "<@U1>", at: "2026-12-04T06:20:00.000Z" } }),
    );
    expect(json).toContain("*Latest update*\\n4.17 is live");
    expect(json).toContain("<@U1> · <!date^1796365200^");
  });
  it("truncates a very long update", () => {
    const json = JSON.stringify(dashboardBlocks({ ...base, latestUpdate: { text: "x".repeat(5000) } }));
    expect(json).toContain("…");
    expect(json).not.toContain("x".repeat(1600));
  });
  it("shows the current summary as a small labelled note under the latest update", () => {
    const blocks = dashboardBlocks({
      ...base,
      latestUpdate: { text: "4.17 is live" },
      currentSummary: { text: "Members on app orders missed points.", at: "2026-12-04T06:20:00.000Z" },
    }) as { type: string; elements?: { text: string }[]; text?: { text: string } }[];
    const latest = blocks.findIndex((b) => b.text?.text?.includes("Latest update"));
    const summary = blocks.findIndex((b) => b.type === "context" && b.elements?.[0].text.includes("*Current summary*"));
    expect(summary).toBeGreaterThan(latest);
    expect(blocks[summary].elements![0].text).toContain("Members on app orders missed points.");
    expect(blocks[summary].elements![0].text).toContain("<!date^1796365200^");
    expect(JSON.stringify(dashboardBlocks(base))).not.toContain("Current summary");
  });
});

describe("latestUpdateParts / statusChangeNotice (#224)", () => {
  it("splits a '<@U>: body' update into author and text", () => {
    expect(latestUpdateParts("<@U1>: rolling back")).toEqual({ text: "rolling back", by: "<@U1>" });
  });
  it("a status change with no note has no text", () => {
    expect(latestUpdateParts("Status set to *monitoring* by <@U1>.", "<@U1>")).toEqual({ by: "<@U1>" });
    expect(latestUpdateParts("Status set to *monitoring* by _bot (agent)_.")).toEqual({ by: "_bot (agent)_" });
  });
  it("a plain note keeps the given author", () => {
    expect(latestUpdateParts("4.17 is live", "<@U1>")).toEqual({ text: "4.17 is live", by: "<@U1>" });
  });
  it("announces the change, who made it and the note", () => {
    const n = statusChangeNotice("identified", "monitoring", "<@U1>", "4.17 is live");
    expect(n).toContain("Status changed from Identified to *Monitoring* by <@U1>: 4.17 is live");
    // No "Pinned incident summary updated." line (#596).
    expect(n).not.toMatch(/Pinned incident summary|:pushpin:/);
    expect(n).toBe(":eyes: Status changed from Identified to *Monitoring* by <@U1>: 4.17 is live");
  });
  it("no previous status or no note still reads well", () => {
    expect(statusChangeNotice(undefined, "identified", undefined, undefined)).toBe(":wrench: Status set to *Identified*.");
  });
});

import { sliceSafe } from "../src/incidents/dashboard";
describe("sliceSafe (#673)", () => {
  it("never leaves half an emoji at the cut", () => {
    const t = "a".repeat(149) + "🔥" + "b";
    const out = sliceSafe(t, 150);
    expect(out).toBe("a".repeat(149));
    expect(/[\ud800-\udbff]$/.test(out)).toBe(false);
    expect(sliceSafe(t, 151)).toBe("a".repeat(149) + "🔥");
    expect(sliceSafe("short", 150)).toBe("short");
  });
});
