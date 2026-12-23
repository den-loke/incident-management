import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setPracticeSlackClient } from "../src/practice/api";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { isBareDrillTag, isDrillName, markDrill, purgeDrills } from "../src/incidents/drills";
import { declareIncident } from "../src/incidents/commands";
import { buildReport } from "../src/reporting/service";
import { buildInsights } from "../src/reporting/insights";
import { listIncidentHistory } from "../src/reporting/followups";
import { D1Db } from "../src/status/d1";
import type { Env } from "../src/env";

// Unique ids and a far-past window so other files' rows don't interfere (shared D1).
const REAL = "inc_drilltest_real";
const DRILL = "inc_drilltest_drill";
const FROM = "2001-01-01T00:00:00.000Z";
const TO = "2001-02-01T00:00:00.000Z";
const declared: string[] = [];

async function seed(id: string, drill: boolean) {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO incidents (id, name, status, severity, routing_path, created_at, resolved_at, last_updated_at, is_drill)
     VALUES (?, ?, 'resolved', 'sev2', 'internal', '2001-01-10T00:00:00.000Z', '2001-01-10T01:00:00.000Z', '2001-01-10T01:00:00.000Z', ?)`,
  ).bind(id, id, drill ? 1 : 0).run();
}

async function cleanup(ids: string[]) {
  for (const id of ids) {
    for (const t of ["incident_updates", "incident_messages", "incident_roles", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
}

beforeEach(() => {
  __setIncidentClientOverrides({ slack: () => new FakeSlackClient(true), summarizer: () => new FakeSummarizer(true) });
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setPracticeSlackClient(undefined);
});
afterAll(async () => cleanup([REAL, DRILL, ...declared]));

describe("drill tagging", () => {
  it("treats a title that is only drill tags as no title (#347)", () => {
    for (const t of ["[E2E]", " [DRILL] ", "[drill][test]", "[E2E] [DRILL]"]) expect(isBareDrillTag(t)).toBe(true);
    for (const t of ["[E2E] checkout down", "Real outage", "", "[DRILL]x"]) expect(isBareDrillTag(t)).toBe(false);
  });

  it("ignores zero-width characters around and between drill tags (#486)", () => {
    for (const t of ["[E2E]\u200B", "\u200B[E2E]\u2060", "[DRILL]\u200D [TEST]\uFEFF", "\u200B\u200C[e2e]"]) expect(isBareDrillTag(t)).toBe(true);
    expect(isBareDrillTag("[E2E]\u200B checkout down")).toBe(false);
    expect(isDrillName("\u200B[E2E] checkout down")).toBe(true);
    expect(isDrillName("\u2060\u180E [drill] db failover")).toBe(true);
  });

  it("a declare whose name starts with a zero-width space before [E2E] is a drill, stored without it (#486)", async () => {
    const { incidentId } = await declareIncident(env as unknown as Env, "\u200B[E2E] hidden prefix run\u200B");
    declared.push(incidentId);
    const row = await env.DB.prepare("SELECT name, is_drill FROM incidents WHERE id = ?").bind(incidentId).first<{ name: string; is_drill: number }>();
    expect(row).toEqual({ name: "[E2E] hidden prefix run", is_drill: 1 });
  });

  it("the practice API refuses a name that is a drill tag plus zero-width characters (#486)", async () => {
    __setPracticeSlackClient(() => new FakeSlackClient(true));
    const res = await SELF.fetch("https://x/api/practice/incidents", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer e2e-practice-token" },
      body: JSON.stringify({ persona: "incident_commander", name: "[E2E] \u200B\u200B" }),
    });
    expect(res.status).toBe(400);
  });

  it("recognises [E2E] and [DRILL] prefixes only", () => {
    expect(isDrillName("[E2E] checkout down")).toBe(true);
    expect(isDrillName("  [drill] db failover")).toBe(true);
    expect(isDrillName("Checkout down [E2E]")).toBe(false);
    expect(isDrillName("Real outage")).toBe(false);
  });

  it("a declare named [E2E] … is a drill; a normal one isn't", async () => {
    const drill = await declareIncident(env as unknown as Env, "[E2E] persona run");
    const real = await declareIncident(env as unknown as Env, "Drill-free real incident");
    declared.push(drill.incidentId, real.incidentId);
    const flag = async (id: string) =>
      (await env.DB.prepare("SELECT is_drill FROM incidents WHERE id = ?").bind(id).first<{ is_drill: number }>())?.is_drill;
    expect(await flag(drill.incidentId)).toBe(1);
    expect(await flag(real.incidentId)).toBe(0);
  });

  it("practice API declares are drills", async () => {
    __setPracticeSlackClient(() => new FakeSlackClient(true));
    const res = await SELF.fetch("https://x/api/practice/incidents", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer e2e-practice-token" },
      body: JSON.stringify({ persona: "incident_commander", name: "Practice run" }),
    });
    expect(res.status).toBe(201);
    const { incidentId } = (await res.json()) as { incidentId: string };
    declared.push(incidentId);
    const row = await env.DB.prepare("SELECT is_drill FROM incidents WHERE id = ?").bind(incidentId).first<{ is_drill: number }>();
    expect(row?.is_drill).toBe(1);
  });
});

describe("analytics exclude drills", () => {
  it("report, insights and history count only the real incident", async () => {
    await seed(REAL, false);
    await seed(DRILL, true);
    const db = new D1Db(env.DB);
    const report = await buildReport(db, FROM, TO);
    expect(report.opened).toBe(1);
    const insights = await buildInsights(db, FROM, TO);
    expect(insights.total_opened).toBe(1);
    const history = await listIncidentHistory(db, { limit: 1000 });
    expect(history.some((h) => h.id === DRILL)).toBe(false);
    expect(history.some((h) => h.id === REAL)).toBe(true);
    expect(history.every((h) => h.is_drill === undefined)).toBe(true);
  });

  it("history lists drills, marked, only when include_drills is set (#511)", async () => {
    await seed(REAL, false);
    await seed(DRILL, true);
    const db = new D1Db(env.DB);
    const history = await listIncidentHistory(db, { limit: 1000, include_drills: true });
    expect(history.find((h) => h.id === DRILL)?.is_drill).toBe(true);
    expect(history.find((h) => h.id === REAL)?.is_drill).toBe(false);
  });

  it("include_drills never brings back a force-closed real incident, and marks a force-closed drill (#572)", async () => {
    const realClosed = "inc_drilltest_fc_real";
    const drillClosed = "inc_drilltest_fc_drill";
    declared.push(realClosed, drillClosed);
    await seed(realClosed, false);
    await seed(drillClosed, true);
    await seed(DRILL, true);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved', force_closed_at = ? WHERE id IN (?, ?)")
      .bind(FROM, realClosed, drillClosed).run();
    const db = new D1Db(env.DB);

    const withDrills = await listIncidentHistory(db, { limit: 1000, include_drills: true });
    expect(withDrills.some((h) => h.id === realClosed)).toBe(false);
    expect(withDrills.find((h) => h.id === drillClosed)).toMatchObject({ is_drill: true, force_closed: true });
    expect(withDrills.find((h) => h.id === DRILL)).toMatchObject({ is_drill: true, force_closed: false });

    const byDefault = await listIncidentHistory(db, { limit: 1000 });
    expect(byDefault.some((h) => h.id === realClosed || h.id === drillClosed)).toBe(false);
    expect(byDefault.every((h) => h.force_closed === undefined)).toBe(true);
  });
});

describe("purge", () => {
  it("archives drill channels and deletes drill rows, leaving real incidents", async () => {
    const id = "inc_drilltest_purge";
    await seed(id, false);
    await markDrill(env as unknown as Env, id);
    await env.DB.prepare("INSERT OR IGNORE INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)")
      .bind("C_DRILLTEST", id, id).run();
    await seed(REAL, false);
    const slack = new FakeSlackClient(true);
    const result = await purgeDrills(env as unknown as Env, slack, [id, REAL]);
    expect(result).toEqual({ incidents: 1, channels_archived: 1, channels_failed: 0 });
    expect(slack.archived).toEqual(["C_DRILLTEST"]);
    expect(await env.DB.prepare("SELECT id FROM incidents WHERE id = ?").bind(id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT channel FROM incident_channels WHERE incident_id = ?").bind(id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM incidents WHERE id = ?").bind(REAL).first()).not.toBeNull();
  });

  it("purges a drill that an alert was promoted into, keeping the alert", async () => {
    const id = "inc_drilltest_promoted";
    const alertId = "alert_drilltest_promoted";
    await seed(id, true);
    await env.DB.prepare("INSERT OR IGNORE INTO oncall_alerts (id, source, title, status, incident_id) VALUES (?, 'http', 'x', 'resolved', ?)")
      .bind(alertId, id).run();
    const result = await purgeDrills(env as unknown as Env, new FakeSlackClient(true), [id]);
    expect(result.incidents).toBe(1);
    expect(await env.DB.prepare("SELECT id FROM incidents WHERE id = ?").bind(id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT incident_id FROM oncall_alerts WHERE id = ?").bind(alertId).first()).toEqual({ incident_id: null });
    await env.DB.prepare("DELETE FROM oncall_alerts WHERE id = ?").bind(alertId).run();
  });

  it("the purge route can be narrowed to specific drills", async () => {
    const keep = "inc_drilltest_keep";
    const drop = "inc_drilltest_drop";
    await seed(keep, true);
    await seed(drop, true);
    const res = await SELF.fetch("https://x/api/practice/drills/purge", {
      method: "POST",
      headers: { authorization: "Bearer e2e-practice-token", "content-type": "application/json" },
      body: JSON.stringify({ ids: [drop, REAL] }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { incidents: number }).incidents).toBe(1);
    expect(await env.DB.prepare("SELECT id FROM incidents WHERE id = ?").bind(drop).first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM incidents WHERE id = ?").bind(keep).first()).not.toBeNull();
    await cleanup([keep]);
  });

  it("treats [TEST] names as drills too", () => {
    expect(isDrillName("[TEST] Mock incident")).toBe(true);
  });

  it("the purge route needs the practice token", async () => {
    const res = await SELF.fetch("https://x/api/practice/drills/purge", { method: "POST" });
    expect(res.status).toBe(401);
  });
});
