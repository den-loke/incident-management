import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { D1Db } from "../src/status/d1";
import { buildReport, normalizePeriod, periodWindow, reportToCsv } from "../src/reporting/service";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import type { Report } from "../src/reporting/service";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";

async function inc(id: string, created: string, resolved: string | null, status = resolved ? "resolved" : "investigating") {
  await env.DB.prepare(
    "INSERT INTO incidents (id, name, status, created_at, resolved_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(id, id, status, created, resolved)
    .run();
}
async function upd(id: string, incId: string, at: string) {
  await env.DB.prepare(
    "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, 'x', 'investigating', ?)",
  )
    .bind(id, incId, at)
    .run();
}

describe("reporting", () => {
  afterEach(async () => {
    for (const t of ["postmortem_action_items", "postmortems", "incident_updates", "incidents"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  it("periodWindow maps tokens to windows", () => {
    const now = new Date("2026-09-30T00:00:00.000Z");
    expect(periodWindow("30d", now).from).toBe("2026-08-31T00:00:00.000Z");
    expect(periodWindow("all", now).from).toBe("1970-01-01T00:00:00.000Z");
    expect(periodWindow("bogus", now).from).toBe("2026-08-31T00:00:00.000Z"); // defaults 30d
  });

  it("computes opened/resolved/open_now/MTTR/MTTA/backlog", async () => {
    // Window: all of September.
    const from = "2026-09-01T00:00:00.000Z";
    const to = "2026-10-01T00:00:00.000Z";

    // A: opened+resolved in window; open->resolve = 1h; first ack update +10m.
    await inc("A", "2026-09-02T00:00:00.000Z", "2026-09-02T01:00:00.000Z");
    await upd("A0", "A", "2026-09-02T00:00:00.000Z"); // opening update
    await upd("A1", "A", "2026-09-02T00:10:00.000Z"); // ack
    // B: opened in window, still open; ack +20m.
    await inc("B", "2026-09-03T00:00:00.000Z", null);
    await upd("B0", "B", "2026-09-03T00:00:00.000Z");
    await upd("B1", "B", "2026-09-03T00:20:00.000Z");
    // Backlog: one done, one open action item on a post-mortem.
    await env.DB.prepare("INSERT INTO postmortems (id, incident_id, status) VALUES ('pmA','A','draft')").run();
    await env.DB.prepare("INSERT INTO postmortem_action_items (id, postmortem_id, description, done) VALUES ('i1','pmA','x',0)").run();
    await env.DB.prepare("INSERT INTO postmortem_action_items (id, postmortem_id, description, done) VALUES ('i2','pmA','y',1)").run();

    const r = await buildReport(new D1Db(env.DB), from, to);
    expect(r.opened).toBe(2);
    expect(r.resolved).toBe(1);
    expect(r.open_now).toBe(1);
    expect(r.mttr_seconds).toBe(3600); // A: 1h
    expect(r.mtta_seconds).toBe((600 + 1200) / 2); // A 10m, B 20m -> mean 15m
    expect(r.open_action_items).toBe(1);
  });

  it("does not count a jump straight to resolved as the acknowledgement (#521)", async () => {
    const from = "2026-09-01T00:00:00.000Z";
    const to = "2026-10-01T00:00:00.000Z";
    // Several investigating updates, then resolved after 3m: identified_at was
    // stamped by the resolve, so MTTA must be the first follow-up (+1m), not 3m.
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, created_at, resolved_at, identified_at) VALUES ('S','S','resolved',?,?,?)",
    )
      .bind("2026-09-04T00:00:00.000Z", "2026-09-04T00:03:00.000Z", "2026-09-04T00:03:00.000Z")
      .run();
    await upd("S0", "S", "2026-09-04T00:00:00.000Z");
    await upd("S1", "S", "2026-09-04T00:01:00.000Z");
    await upd("S2", "S", "2026-09-04T00:02:00.000Z");
    await upd("S3", "S", "2026-09-04T00:03:00.000Z");
    // A real identify at +5m still wins over the update proxy.
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, created_at, resolved_at, identified_at) VALUES ('T','T','resolved',?,?,?)",
    )
      .bind("2026-09-05T00:00:00.000Z", "2026-09-05T01:00:00.000Z", "2026-09-05T00:05:00.000Z")
      .run();
    await upd("T0", "T", "2026-09-05T00:00:00.000Z");
    await upd("T1", "T", "2026-09-05T00:02:00.000Z");

    const r = await buildReport(new D1Db(env.DB), from, to);
    expect(r.mttr_seconds).toBe((180 + 3600) / 2);
    // Whichever comes first (#616): T's update at +2m beats its identify at +5m.
    expect(r.mtta_seconds).toBe((60 + 120) / 2);
  });

  it("MTTA counts the first posted update after the declare, with no opening update, ignoring events and facts (#604)", async () => {
    const from = "2026-09-01T00:00:00.000Z";
    const to = "2026-10-01T00:00:00.000Z";
    // Declared with no description, so no opening update is stored. Never
    // identified; resolved straight from investigating.
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, created_at, resolved_at, identified_at) VALUES ('U','U','resolved',?,?,?)",
    )
      .bind("2026-09-06T00:00:00.000Z", "2026-09-06T01:00:00.000Z", "2026-09-06T01:00:00.000Z")
      .run();
    // Events the app recorded (a lead taken at +1m, a page at +2m) are not a response.
    await env.DB.prepare(
      "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES ('U1','U','Engineering Lead taken by <@U1>.','investigating','2026-09-06T00:01:00.000Z','event'), ('U2','U','Engineering on-call paged automatically.','investigating','2026-09-06T00:02:00.000Z','event')",
    ).run();
    // A fact dated before the declare doesn't count either.
    await env.DB.prepare(
      "INSERT INTO incident_facts (id, incident_id, occurred_at, body, added_by, added_at) VALUES ('fU','U','2026-09-05T23:00:00.000Z','errors began','web:U1','2026-09-06T00:03:00.000Z')",
    ).run();
    await upd("U3", "U", "2026-09-06T00:07:00.000Z"); // the first real response: +7m
    await upd("U4", "U", "2026-09-06T00:20:00.000Z");
    // Old shape still works: an opening update at the declare instant is skipped.
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, created_at, resolved_at, identified_at) VALUES ('V','V','resolved',?,?,?)",
    )
      .bind("2026-09-07T00:00:00.000Z", "2026-09-07T01:00:00.000Z", "2026-09-07T01:00:00.000Z")
      .run();
    await upd("V0", "V", "2026-09-07T00:00:00.000Z");
    await upd("V1", "V", "2026-09-07T00:04:00.000Z");

    const r = await buildReport(new D1Db(env.DB), from, to);
    expect(r.mtta_seconds).toBe((420 + 240) / 2);
    await env.DB.prepare("DELETE FROM incident_facts WHERE id = 'fU'").run();
  });

  it("MTTA: an automatic summary never counts; the first Engineering Lead claim does (#616)", async () => {
    const from = "2026-09-01T00:00:00.000Z";
    const to = "2026-10-01T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, created_at, resolved_at, identified_at) VALUES ('W','W','resolved',?,?,?)",
    )
      .bind("2026-09-08T00:00:00.000Z", "2026-09-08T01:00:00.000Z", "2026-09-08T01:00:00.000Z")
      .run();
    // An automatic summary at +1m: not a person.
    await env.DB.prepare(
      "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES ('W1','W','Progress so far.','investigating','2026-09-08T00:01:00.000Z','summary')",
    ).run();
    // Engineering Lead taken at +3m (audit row), a person's update at +10m.
    await env.DB.prepare(
      "INSERT INTO audit_log (id, at, actor, action, target_type, target_id, detail, source) VALUES ('aW', '2026-09-08T00:03:00.000Z', 'slack:U1', 'incident.role.claim', 'incident', 'W', '{\"role\":\"engineering_lead\",\"outcome\":\"claimed\"}', 'slack')",
    ).run();
    await upd("W2", "W", "2026-09-08T00:10:00.000Z");
    const r = await buildReport(new D1Db(env.DB), from, to);
    expect(r.mtta_seconds).toBe(180);
    await env.DB.prepare("DELETE FROM audit_log WHERE id = 'aW'").run();
  });

  it("returns nulls when nothing resolved/acked", async () => {
    const r = await buildReport(new D1Db(env.DB), "2026-09-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z");
    expect(r.mttr_seconds).toBeNull();
    expect(r.mtta_seconds).toBeNull();
    expect(r.opened).toBe(0);
  });

  it("serializes CSV", () => {
    const r: Report = {
      from: "a", to: "b", opened: 3, resolved: 2, open_now: 1,
      mttr_seconds: 3600, mtta_seconds: null, open_action_items: 4,
    };
    const csv = reportToCsv(r);
    expect(csv).toContain("metric,value");
    expect(csv).toContain("opened,3");
    expect(csv).toContain("mtta_seconds,");
  });

  it("serves the endpoint as JSON and CSV, gated", async () => {
    expect((await SELF.fetch("https://x/api/reports")).status).toBe(401);
    const s = makeSession({ user_id: "U1", team_id: TEAM, name: "Den" });
    const cookie = `${SESSION_COOKIE}=${await signSession(s, SECRET)}`;

    const jsonRes = await SELF.fetch("https://x/api/reports?period=all", { headers: { Cookie: cookie } });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-type")).toContain("application/json");

    const csvRes = await SELF.fetch("https://x/api/reports?period=all&format=csv", { headers: { Cookie: cookie } });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toContain("text/csv");
    expect(csvRes.headers.get("content-disposition")).toContain("attachment");
    expect(csvRes.headers.get("content-disposition")).toContain('filename="incident-report-all.csv"');
  });

  it("normalizePeriod keeps known periods and maps anything else to 30d (#396)", () => {
    for (const p of ["7d", "30d", "90d", "all"]) expect(normalizePeriod(p)).toBe(p);
    for (const p of [null, undefined, "", "bogus", 'x"y', "x\ny", "✓", "ALL"]) expect(normalizePeriod(p)).toBe("30d");
  });

  it("builds the CSV file name only from a known period (#396)", async () => {
    const s = makeSession({ user_id: "U1", team_id: TEAM, name: "Den" });
    const cookie = `${SESSION_COOKIE}=${await signSession(s, SECRET)}`;
    for (const raw of ["bogus", 'x"y', "x%0Ay", "%E2%9C%93"]) {
      const res = await SELF.fetch(`https://x/api/reports?format=csv&period=${raw}`, { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toBe('attachment; filename="incident-report-30d.csv"');
      await res.text();
    }
    const ok = await SELF.fetch("https://x/api/reports?format=csv&period=7d", { headers: { Cookie: cookie } });
    expect(ok.headers.get("content-disposition")).toBe('attachment; filename="incident-report-7d.csv"');
    await ok.text();
  });
});
