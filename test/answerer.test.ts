import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildIncidentContext,
  renderContext,
  readableTime,
  fallbackAnswer,
  answerSystemPrompt,
  answerMention,
  FakeIncidentAnswerer,
  __setIncidentAnswerer,
  type IncidentContext,
} from "../src/incidents/answerer";
import { postIncidentUpdate } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { setSeverity } from "../src/incidents/severity";
import { claimRole } from "../src/roles/service";
import {
  __resetIncidentClientOverrides,
  __setIncidentClientOverrides,
} from "../src/incident";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setControlsSlackClient } from "../src/incidents/controls";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { PostmortemStore } from "../src/postmortem/store";
import { D1Db } from "../src/status/d1";

describe("incident answerer", () => {
  const created: string[] = [];
  beforeEach(() => {
    const fake = new FakeSlackClient(false);
    __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
    __setRolesSlackClient(() => fake);
    __setControlsSlackClient(() => fake);
    __setStakeholderSlackClient(() => fake);
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setRolesSlackClient(undefined);
    __setControlsSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    __setIncidentAnswerer(undefined);
    for (const id of created.splice(0)) {
      await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM incident_roles WHERE incident_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });

  async function declare(name: string) {
    const r = await declareIncident(env as any, name);
    created.push(r.incidentId);
    return r;
  }

  it("names the on-call as a working mention, or as flagged plain text (#236)", async () => {
    const { incidentId } = await declare("On-call mention");
    const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
    const seed = async (rid: string, name: string) => {
      await env.DB.prepare("INSERT INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, ?, NULL, 1, 0)").bind(rid, name).run();
      await env.DB.prepare("INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES ('shift_236', ?, ?, ?, 1)")
        .bind(rid, iso(-3600_000), iso(3600_000)).run();
    };
    const clean = async () => {
      await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = 'shift_236'").run();
      await env.DB.prepare("DELETE FROM oncall_responders WHERE id IN ('U0ONCALL01', 'den')").run();
    };
    try {
      await seed("U0ONCALL01", "Priya");
      let ctx = await buildIncidentContext(env as any, incidentId);
      expect(ctx!.onCall).toBe("<@U0ONCALL01>");
      expect(renderContext(ctx!)).toContain("not the same as the incident roles");
      await clean();
      await seed("den", "den");
      ctx = await buildIncidentContext(env as any, incidentId);
      expect(ctx!.onCall).toContain("den (name only");
      expect(ctx!.onCall).not.toContain("<@");
    } finally {
      await clean();
    }
  });

  it("buildIncidentContext reflects real incident state", async () => {
    const { incidentId, channelId } = await declare("Checkout down");
    await setSeverity(env as any, incidentId, "sev1");
    await claimRole(env as any, incidentId, channelId, "engineering_lead", "U_ENG");
    await postIncidentUpdate(env as any, incidentId, "found the bad deploy", "identified");

    const ctx = await buildIncidentContext(env as any, incidentId);
    expect(ctx).toBeTruthy();
    expect(ctx!.name).toBe("Checkout down");
    expect(ctx!.severity).toContain("SEV1");
    expect(ctx!.status).toBe("identified");
    expect(ctx!.roles.some((r) => r.holder === "U_ENG")).toBe(true);
    expect(ctx!.timeline.some((t) => t.body.includes("found the bad deploy"))).toBe(true);
  });

  it("puts the saved post-mortem and its action items in the context (#307)", async () => {
    const { incidentId } = await declare("Pool saturation");
    let ctx = await buildIncidentContext(env as any, incidentId);
    expect(ctx!.postmortem).toBeNull();
    expect(renderContext(ctx!)).toContain("none saved yet");

    const store = new PostmortemStore(new D1Db(env.DB));
    try {
      const pm = await store.saveDraft(incidentId, {
        summary: "Connection pool ran out",
        impact: "",
        root_cause: "Pool size too small",
        contributing_factors: "",
        action_items: ["Add a pool saturation alert", "Raise the pool size", "Write the runbook <!channel>"],
      });
      const [alert, raise, runbook] = pm.action_items;
      await store.setActionItemOwnerDue(alert.id, { owner: "Eddie", owner_slack_id: "U_EDDIE", due_at: "2026-12-12" });
      await store.setActionItemOwnerDue(runbook.id, { owner: "Sam", owner_slack_id: null, due_at: null });
      await store.setActionItemDone(raise.id, true);

      ctx = await buildIncidentContext(env as any, incidentId);
      expect(ctx!.postmortem!.status).toBe("draft");
      expect(ctx!.postmortem!.actionItems).toHaveLength(3);
      let text = renderContext(ctx!);
      expect(text).toContain("DRAFT, not published yet");
      expect(text).toContain("Root cause: Pool size too small");
      expect(text).toMatch(/Add a pool saturation alert \| owner: <@U_EDDIE> \| due: 2026-12-12 \| open/);
      expect(text).toMatch(/Raise the pool size \| owner: nobody yet \| due: no date \| DONE/);
      expect(text).toMatch(/Write the runbook .* \| owner: Sam \(name only/);
      // Text typed on the web can't ping the channel when the bot quotes it.
      expect(text).not.toContain("<!channel>");

      await store.publish(incidentId);
      ctx = await buildIncidentContext(env as any, incidentId);
      text = renderContext(ctx!);
      expect(ctx!.postmortem!.publishedAt).toBeTruthy();
      expect(text).toContain(`PUBLISHED at ${readableTime(ctx!.postmortem!.publishedAt!, ctx!.timeZone)}`);
    } finally {
      await env.DB.prepare("DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)").bind(incidentId).run();
      await env.DB.prepare("DELETE FROM postmortems WHERE incident_id = ?").bind(incidentId).run();
    }
  });

  it("puts the post-mortem's impact and contributing factors in the context (#712)", async () => {
    const { incidentId } = await declare("Menu photos failing");
    const store = new PostmortemStore(new D1Db(env.DB));
    const save = (impact: string, contributing_factors: string) =>
      store.saveDraft(incidentId, { summary: "s", impact, root_cause: "r", contributing_factors, action_items: [] });
    try {
      await save("About 340 venues could not upload photos <!channel>", `Nobody owned the expiry calendar. ${"x".repeat(700)}`);
      let text = renderContext((await buildIncidentContext(env as any, incidentId))!);
      expect(text).toContain("  Impact: About 340 venues could not upload photos");
      expect(text).toContain("  Contributing factors & learnings: Nobody owned the expiry calendar.");
      // Clipped and defused like the other fields.
      expect(text).not.toContain("x".repeat(600));
      expect(text).not.toContain("<!channel>");

      await save("", "");
      text = renderContext((await buildIncidentContext(env as any, incidentId))!);
      expect(text).toContain("  Impact: (empty)");
      expect(text).toContain("  Contributing factors & learnings: (empty)");
    } finally {
      await env.DB.prepare("DELETE FROM postmortems WHERE incident_id = ?").bind(incidentId).run();
    }
  });

  it("marks which action items are overdue, and gives the current time (#693)", async () => {
    const { incidentId } = await declare("Overdue follow-ups");
    const store = new PostmortemStore(new D1Db(env.DB));
    const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    // Midnight UTC has already passed, but the due day has not ended (#694).
    const today = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    try {
      const pm = await store.saveDraft(incidentId, {
        summary: "s",
        impact: "",
        root_cause: "",
        contributing_factors: "",
        action_items: ["Was due yesterday", "Due today", "Due tomorrow", "Has no date", "Late but done"],
      });
      const [late, dueToday, tomorrow, , done] = pm.action_items;
      const due = (id: string, due_at: string) =>
        store.setActionItemOwnerDue(id, { owner: "Eddie", owner_slack_id: null, due_at });
      await due(late.id, inHours(-24));
      await due(dueToday.id, today);
      await due(tomorrow.id, inHours(24));
      await due(done.id, inHours(-24));
      await store.setActionItemDone(done.id, true);

      const ctx = await buildIncidentContext(env as any, incidentId);
      const text = renderContext(ctx!);
      expect(text).toMatch(/Was due yesterday \|.*\| open, OVERDUE$/m);
      expect(text).toMatch(/Due today \|.*\| open, not overdue$/m);
      expect(text).toMatch(/Due tomorrow \|.*\| open, not overdue$/m);
      expect(text).toMatch(/Has no date \|.*\| open$/m);
      expect(text).toMatch(/Late but done \|.*\| DONE$/m);
      expect(text).toContain(`Time now: ${readableTime(ctx!.now!, ctx!.timeZone)}`);
      expect(Math.abs(Date.now() - Date.parse(ctx!.now!))).toBeLessThan(60_000);
      expect(answerSystemPrompt(ctx!)).toContain("only source for what is overdue");
    } finally {
      await env.DB.prepare("DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)").bind(incidentId).run();
      await env.DB.prepare("DELETE FROM postmortems WHERE incident_id = ?").bind(incidentId).run();
    }
  });

  it("says the post-mortem could not be loaded, not that there is none (#307)", () => {
    const ctx = { postmortem: undefined } as unknown as IncidentContext;
    Object.assign(ctx, { roles: [], timeline: [], durations: {}, maintenance: [] });
    expect(renderContext(ctx)).toContain("could not be loaded");
  });

  it("buildIncidentContext returns null for an unknown incident", async () => {
    expect(await buildIncidentContext(env as any, "INC-nope")).toBeNull();
  });

  it("renderContext includes the grounded facts", () => {
    const ctx: IncidentContext = {
      incidentId: "INC-9",
      name: "DB latency",
      status: "monitoring",
      severity: "SEV2",
      routingPath: "internal",
      createdAt: "2026-09-11T00:00:00.000Z",
      resolvedAt: null,
      roles: [{ role: "Engineering Lead", holder: "U_A" }],
      onCall: "Alice",
      durations: { total_seconds: 3600, time_to_identify_seconds: 600, time_to_resolve_seconds: null },
      timeline: [{ at: "2026-09-11T00:05:00.000Z", status: "investigating", body: "looking" }],
    };
    const text = renderContext(ctx);
    expect(text).toContain("INC-9");
    expect(text).toContain("DB latency");
    expect(text).toContain("SEV2");
    expect(text).toContain("<@U_A>");
    expect(text).toContain("Alice");
    expect(text).toContain("looking");
    expect(text).toContain("1h 0m"); // total duration formatted
  });

  it("states the current status as live and gives every time a date and zone (#458)", () => {
    const ctx: IncidentContext = {
      incidentId: "INC-227",
      name: "Menu sync lag",
      status: "resolved",
      severity: "SEV3",
      routingPath: "internal",
      createdAt: "2026-12-12T11:40:00.000Z",
      resolvedAt: "2026-12-12T12:03:48.000Z",
      roles: [],
      onCall: null,
      durations: { total_seconds: null, time_to_identify_seconds: null, time_to_resolve_seconds: null },
      timeline: [{ at: "2026-12-12T12:03:48.000Z", status: "resolved", body: "sync caught up" }],
      timeZone: "Australia/Melbourne",
    };
    const text = renderContext(ctx);
    expect(text).toContain("Current state (live from the incident record");
    expect(text).toContain("Status: resolved");
    // 12:03 UTC is 23:03 the same day in Melbourne (AEDT, UTC+11).
    expect(text).toContain("Resolved: 12 Dec 2026, 23:03 AEDT");
    expect(text).toContain("Declared: 12 Dec 2026, 22:40 AEDT");
    expect(text).toContain("[12 Dec 2026, 23:03 AEDT] (resolved) sync caught up");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/); // no raw ISO left

    const prompt = answerSystemPrompt(ctx);
    expect(prompt).toContain("live, current values");
    expect(prompt).toContain("Never say the current status is unknown");
    expect(prompt).toContain("never a bare clock time");
    expect(prompt).not.toContain("timeline updates only");
  });

  it("readableTime falls back to UTC and leaves junk alone (#458)", () => {
    expect(readableTime("2026-12-13T02:21:07.000Z")).toBe("13 Dec 2026, 02:21 UTC");
    expect(readableTime("2026-12-13T02:21:07.000Z", "Not/AZone")).toBe("13 Dec 2026, 02:21 UTC");
    expect(readableTime("x")).toBe("x");
  });

  it("fallbackAnswer is grounded in status/severity/roles", () => {
    const ctx: IncidentContext = {
      incidentId: "INC-3",
      name: "Auth outage",
      status: "investigating",
      severity: "SEV1",
      routingPath: "internal",
      createdAt: "x",
      resolvedAt: null,
      roles: [{ role: "Engineering Lead", holder: "U_ENG" }],
      onCall: null,
      durations: { total_seconds: null, time_to_identify_seconds: null, time_to_resolve_seconds: null },
      timeline: [],
    };
    const a = fallbackAnswer(ctx);
    expect(a).toContain("INC-3");
    expect(a).toContain("investigating");
    expect(a).toContain("SEV1");
    expect(a).toContain("<@U_ENG>");
  });

  it("never offers refused changes on a resolved incident (#444)", () => {
    const base: IncidentContext = {
      incidentId: "INC-9",
      name: "$0 orders",
      status: "resolved",
      severity: "SEV2",
      routingPath: "internal",
      createdAt: "x",
      resolvedAt: "y",
      roles: [],
      onCall: null,
      durations: { total_seconds: null, time_to_identify_seconds: null, time_to_resolve_seconds: null },
      timeline: [],
    };
    const notice =
      "INC-9 is already resolved, so nothing was changed. If it's broken again, declare a new incident from a channel that isn't an incident channel and mention INC-9 in it.";
    const fb = fallbackAnswer(base);
    expect(fb).toContain(notice);
    expect(fb).not.toContain("Ask me to");
    const prompt = answerSystemPrompt(base);
    expect(prompt).toContain(notice);
    expect(prompt).not.toContain("suggest what you CAN do");
    expect(prompt).toContain("never offer any of those");

    // An open incident keeps the usual offer, in both places.
    const open = { ...base, status: "investigating", resolvedAt: null };
    expect(fallbackAnswer(open)).toContain("Ask me to post an update");
    expect(fallbackAnswer(open)).not.toContain("already resolved");
    expect(answerSystemPrompt(open)).toContain("suggest what you CAN do");
    expect(answerSystemPrompt(open)).not.toContain("already resolved");
  });

  it("answerMention answers via the injected answerer", async () => {
    const { incidentId } = await declare("Payments flaky");
    const fake = new FakeIncidentAnswerer();
    __setIncidentAnswerer(() => fake);
    const reply = await answerMention(env as any, incidentId, "how bad is it?");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].question).toBe("how bad is it?");
    expect(reply).toContain(incidentId);
  });

  it("answerMention handles an unknown incident gracefully", async () => {
    const reply = await answerMention(env as any, "INC-nope", "status?");
    expect(reply.toLowerCase()).toContain("couldn't find");
  });
});
