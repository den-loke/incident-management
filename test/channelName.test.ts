import { env } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { declareIncident, __setDeclareSlackClient } from "../src/incidents/commands";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { channelName, channelNamePattern, channelPatternProblem, DEFAULT_CHANNEL_NAME_PATTERN, nextChannelName } from "../src/incidents/channelName";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import type { Env } from "../src/env";

// Configurable incident channel names (#618).
const RAISED = "2026-12-23T22:30:00.000Z"; // 24 Dec in Melbourne, 23 Dec UTC

describe("channel name pattern (#618)", () => {
  it("defaults to today's names", () => {
    expect(channelName({}, "INC-42", RAISED)).toBe("inc-42");
    expect(channelName({}, "INC-42", RAISED, true)).toBe("inc-42-drill");
    expect(channelNamePattern({ CHANNEL_NAME_PATTERN: "" })).toBe(DEFAULT_CHANNEL_NAME_PATTERN);
  });
  it("fills in a prefix, the UTC date and the number; a drill still ends in -drill", () => {
    const e = { CHANNEL_NAME_PATTERN: "eng-incident-{date}-{number}" };
    expect(channelName(e, "INC-3", RAISED)).toBe("eng-incident-2026-12-23-3");
    expect(channelName(e, "INC-3", RAISED, true)).toBe("eng-incident-2026-12-23-3-drill");
    expect(channelName({ CHANNEL_NAME_PATTERN: "incident-{number}" }, "INC-7", RAISED)).toBe("incident-7");
    expect(channelName({ CHANNEL_NAME_PATTERN: "Inc-{Date}" }, "INC-7", RAISED)).toBe("inc-2026-12-23"); // lowercased
  });
  it("placeholders work in any order, with or without the number, and -drill stays last (#620)", () => {
    const cases: [string, boolean, string][] = [
      ["eng-incident-{number}-{date}", false, "eng-incident-3-2026-12-23"],
      ["eng-incident-{number}-{date}", true, "eng-incident-3-2026-12-23-drill"],
      ["eng-incident-{date}-{number}", false, "eng-incident-2026-12-23-3"],
      ["eng-incident-{date}-{number}", true, "eng-incident-2026-12-23-3-drill"],
      ["{date}-inc", false, "2026-12-23-inc"],
      ["inc-{date}", true, "inc-2026-12-23-drill"],
      ["{number}_inc_{date}", false, "3_inc_2026-12-23"],
    ];
    for (const [pattern, drill, want] of cases) {
      expect(channelPatternProblem(pattern)).toBeNull();
      expect(channelName({ CHANNEL_NAME_PATTERN: pattern }, "INC-3", RAISED, drill)).toBe(want);
    }
    // Without the number, a taken name is numbered before -drill.
    expect(nextChannelName(channelName({ CHANNEL_NAME_PATTERN: "inc-{date}" }, "INC-3", RAISED, true), 1)).toBe("inc-2026-12-23-2-drill");
  });

  it("refuses unusable patterns, falling back to the default", () => {
    expect(channelPatternProblem("inc-{number}")).toBeNull();
    expect(channelPatternProblem("inc-{date}")).toBeNull();
    expect(channelPatternProblem("incident")).toMatch(/include/);
    expect(channelPatternProblem("inc.{number}")).toMatch(/lowercase/);
    expect(channelPatternProblem("inc-{when}")).toMatch(/placeholder/);
    expect(channelPatternProblem(`${"x".repeat(70)}-{number}`)).toMatch(/too long/);
    expect(channelName({ CHANNEL_NAME_PATTERN: "inc.{number}" }, "INC-9", RAISED)).toBe("inc-9");
  });
  it("numbers a taken name before -drill", () => {
    expect(nextChannelName("inc-2026-12-23", 1)).toBe("inc-2026-12-23-2");
    expect(nextChannelName("inc-2026-12-23-drill", 2)).toBe("inc-2026-12-23-3-drill");
  });
});

describe("creating the channel with a pattern (#618)", () => {
  const created: string[] = [];
  let slack: FakeSlackClient;
  beforeEach(() => {
    slack = new FakeSlackClient();
    slack.uniqueChannelNames = true;
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setDeclareSlackClient(() => slack);
    __setDashboardSlackClient(() => slack);
  });
  afterEach(() => {
    __resetIncidentClientOverrides();
    __setDeclareSlackClient(undefined);
    __setDashboardSlackClient(undefined);
  });
  afterAll(async () => {
    for (const id of created) {
      for (const t of ["incident_updates", "incident_roles", "incident_channels", "incident_messages"]) {
        await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
      }
      await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });
  it("uses the pattern, and a date-only pattern gets -2 when the name is taken; the stored channel id is what's used", async () => {
    const E = { ...(env as unknown as Env), CHANNEL_NAME_PATTERN: "eng-incident-{date}" } as Env;
    const a = await declareIncident(E, "Channel pattern A");
    const b = await declareIncident(E, "Channel pattern B");
    created.push(a.incidentId, b.incidentId);
    const today = new Date().toISOString().slice(0, 10);
    expect(slack.created.slice(-2)).toEqual([`eng-incident-${today}`, `eng-incident-${today}-2`]);
    expect(a.channelId).toBe(`C_eng-incident-${today}`);
    expect(b.channelId).toBe(`C_eng-incident-${today}-2`);
    const row = await env.DB.prepare("SELECT channel FROM incident_channels WHERE incident_id = ?").bind(b.incidentId).first<{ channel: string }>();
    expect(row!.channel).toBe(b.channelId);
  });
});
