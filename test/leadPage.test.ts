import { env } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { sweepUnclaimedLeadPages } from "../src/incidents/leadPage";
import { purgeDrills } from "../src/incidents/drills";
import { __setNotifierSlackClient } from "../src/oncall/notifier";
import { FakeSlackClient } from "../src/clients/fakeSlack";

// Unique per file: shared D1 (isolatedStorage:false).
const P = "INC-LP";
const ids: string[] = [];

async function seed(
  suffix: string,
  o: { severity: string; route: string; status?: string; drill?: boolean },
): Promise<string> {
  const id = `${P}${suffix}`;
  ids.push(id);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO incidents (id, name, status, severity, routing_path, created_at, last_updated_at, is_drill)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, `Lead page ${suffix}`, o.status ?? "investigating", o.severity, o.route, now, now, o.drill ? 1 : 0).run();
  await env.DB.prepare("INSERT OR IGNORE INTO incident_channels (incident_id, channel, do_id) VALUES (?, ?, ?)").bind(id, `C_LP_${suffix}`, `do_lp_${suffix}`).run();
  return id;
}

async function backdate(id: string, minutesAgo: number) {
  await env.DB.prepare("UPDATE incident_lead_pages SET eligible_since = ? WHERE incident_id = ?")
    .bind(new Date(Date.now() - minutesAgo * 60_000).toISOString(), id).run();
}

async function claimLead(id: string) {
  await env.DB.prepare("INSERT OR REPLACE INTO incident_roles (incident_id, role, slack_user_id) VALUES (?, 'engineering_lead', 'U_LP_ENG')")
    .bind(id).run();
}

async function alertsFor(id: string) {
  const { results } = await env.DB.prepare(
    "SELECT id, source, status, is_drill, severity FROM oncall_alerts WHERE incident_id = ? AND source = 'lead_unclaimed'",
  ).bind(id).all<{ id: string; source: string; status: string; is_drill: number; severity: string }>();
  return results ?? [];
}

async function leadRow(id: string) {
  return env.DB.prepare("SELECT eligible_since, paged_at, alert_id FROM incident_lead_pages WHERE incident_id = ?")
    .bind(id).first<{ eligible_since: string; paged_at: string | null; alert_id: string | null }>();
}

async function clean() {
  for (const id of ids) {
    await env.DB.prepare("DELETE FROM oncall_escalations WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE incident_id = ?)").bind(id).run();
    await env.DB.prepare("DELETE FROM oncall_alerts WHERE incident_id = ?").bind(id).run();
    for (const t of ["incident_updates", "incident_lead_pages", "incident_roles", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
  ids.length = 0;
}

describe("page Engineering on-call when a severity-driven Full response has no Engineering Lead (#368)", () => {
  beforeEach(() => {
    __setNotifierSlackClient(() => new FakeSlackClient(false));
  });
  afterEach(async () => {
    __setNotifierSlackClient(undefined);
    await clean();
  });
  afterAll(clean);

  it("SEV1 partner incident: starts the window, pages after 5 min with the ladder, and only once", async () => {
    const id = await seed("1", { severity: "sev1", route: "external" });
    await sweepUnclaimedLeadPages(env as any);
    expect((await leadRow(id))?.paged_at).toBeNull();
    expect(await alertsFor(id)).toHaveLength(0);

    await backdate(id, 4);
    await sweepUnclaimedLeadPages(env as any);
    expect(await alertsFor(id)).toHaveLength(0);

    await backdate(id, 6);
    await sweepUnclaimedLeadPages(env as any);
    const alerts = await alertsFor(id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ status: "firing", is_drill: 0, severity: "sev1" });
    expect((await leadRow(id))?.alert_id).toBe(alerts[0].id);
    const esc = await env.DB.prepare("SELECT level, channel FROM oncall_escalations WHERE alert_id = ?").bind(alerts[0].id).all<{ level: number; channel: string }>();
    expect(esc.results).toContainEqual({ level: 0, channel: "slack" });

    // Once per incident: later ticks never page again, even if the alert is acked.
    await env.DB.prepare("UPDATE oncall_alerts SET status = 'ack' WHERE id = ?").bind(alerts[0].id).run();
    await sweepUnclaimedLeadPages(env as any);
    await sweepUnclaimedLeadPages(env as any);
    expect(await alertsFor(id)).toHaveLength(1);
    // On the timeline once, as an event (#602).
    const lines = await env.DB.prepare("SELECT body, kind FROM incident_updates WHERE incident_id = ? AND body LIKE '%paged automatically%'").bind(id).all<{ body: string; kind: string }>();
    expect(lines.results).toEqual([{ body: "Engineering on-call paged automatically: SEV1 with no Engineering Lead after 5 min.", kind: "event" }]);
  });

  it("SEV2 minor incident waits 10 min", async () => {
    const id = await seed("2", { severity: "sev2", route: "support" });
    await sweepUnclaimedLeadPages(env as any);
    await backdate(id, 6);
    await sweepUnclaimedLeadPages(env as any);
    expect(await alertsFor(id)).toHaveLength(0);
    await backdate(id, 11);
    await sweepUnclaimedLeadPages(env as any);
    expect(await alertsFor(id)).toHaveLength(1);
  });

  it("never pages internal incidents, SEV3, resolved incidents, or ones with an Engineering Lead", async () => {
    const internal = await seed("3a", { severity: "sev1", route: "internal" });
    const sev3 = await seed("3b", { severity: "sev3", route: "external" });
    const resolved = await seed("3c", { severity: "sev1", route: "external", status: "resolved" });
    const led = await seed("3d", { severity: "sev1", route: "support" });
    await claimLead(led);
    await sweepUnclaimedLeadPages(env as any);
    for (const id of [internal, sev3, resolved, led]) {
      expect(await leadRow(id)).toBeNull();
      expect(await alertsFor(id)).toHaveLength(0);
    }
  });

  it("forgets the window when the incident stops qualifying before the page", async () => {
    const id = await seed("4", { severity: "sev1", route: "external" });
    await sweepUnclaimedLeadPages(env as any);
    await backdate(id, 4);
    await claimLead(id);
    await sweepUnclaimedLeadPages(env as any);
    expect(await leadRow(id)).toBeNull();
    // Lead released again: a fresh window starts, so no immediate page.
    await env.DB.prepare("DELETE FROM incident_roles WHERE incident_id = ?").bind(id).run();
    await sweepUnclaimedLeadPages(env as any);
    expect(await alertsFor(id)).toHaveLength(0);
    const row = await leadRow(id);
    expect(Date.now() - new Date(row!.eligible_since).getTime()).toBeLessThan(60_000);
  });

  it("stops the ladder once someone takes Engineering Lead", async () => {
    const id = await seed("5", { severity: "sev1", route: "external" });
    await sweepUnclaimedLeadPages(env as any);
    await backdate(id, 6);
    await sweepUnclaimedLeadPages(env as any);
    expect((await alertsFor(id))[0].status).toBe("firing");
    await claimLead(id);
    await sweepUnclaimedLeadPages(env as any);
    expect((await alertsFor(id))[0].status).toBe("resolved");
  });

  it("stops the ladder when the severity is lowered to SEV3 after the page (#414)", async () => {
    const id = await seed("7", { severity: "sev2", route: "external" });
    await sweepUnclaimedLeadPages(env as any);
    await backdate(id, 11);
    await sweepUnclaimedLeadPages(env as any);
    expect((await alertsFor(id))[0].status).toBe("firing");
    await env.DB.prepare("UPDATE incidents SET severity = 'sev3' WHERE id = ?").bind(id).run();
    await sweepUnclaimedLeadPages(env as any);
    const alerts = await alertsFor(id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].status).toBe("resolved");
  });

  it("stops the ladder when the route is made internal after the page (#414)", async () => {
    const id = await seed("8", { severity: "sev1", route: "support" });
    await sweepUnclaimedLeadPages(env as any);
    await backdate(id, 6);
    await sweepUnclaimedLeadPages(env as any);
    expect((await alertsFor(id))[0].status).toBe("firing");
    await env.DB.prepare("UPDATE incidents SET routing_path = 'internal' WHERE id = ?").bind(id).run();
    await sweepUnclaimedLeadPages(env as any);
    expect((await alertsFor(id))[0].status).toBe("resolved");
  });

  it("keeps the ladder going while the incident still needs a lead", async () => {
    const id = await seed("9", { severity: "sev1", route: "external" });
    await sweepUnclaimedLeadPages(env as any);
    await backdate(id, 6);
    await sweepUnclaimedLeadPages(env as any);
    await env.DB.prepare("UPDATE incidents SET severity = 'sev2' WHERE id = ?").bind(id).run();
    await sweepUnclaimedLeadPages(env as any);
    expect((await alertsFor(id))[0].status).toBe("firing");
  });

  it("a drill's page is flagged as a drill (drill on-call only), and purging the drill clears it", async () => {
    const id = await seed("6", { severity: "sev1", route: "external", drill: true });
    await sweepUnclaimedLeadPages(env as any);
    await backdate(id, 6);
    await sweepUnclaimedLeadPages(env as any);
    const alerts = await alertsFor(id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].is_drill).toBe(1);
    const out = await purgeDrills(env as any, new FakeSlackClient(false), [id]);
    expect(out.incidents).toBe(1);
    expect(await leadRow(id)).toBeNull();
  });
});
