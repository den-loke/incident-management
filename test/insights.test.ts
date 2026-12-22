import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { D1Db } from "../src/status/d1";
import { buildInsights } from "../src/reporting/insights";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";

async function inc(
  id: string,
  severity: string,
  routing: string,
  created: string,
  resolved: string | null,
  identified: string | null = null,
) {
  await env.DB.prepare(
    "INSERT INTO incidents (id, name, status, severity, routing_path, created_at, resolved_at, identified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(id, id, resolved ? "resolved" : "investigating", severity, routing, created, resolved, identified).run();
}

describe("insights", () => {
  const clean = async () => {
    for (const t of ["postmortem_action_items", "postmortems", "incident_updates", "incidents"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  };
  // isolatedStorage is off (shared D1); clean both sides so a prior file's rows
  // can't inflate total_opened.
  beforeEach(clean);
  afterEach(clean);

  it("buckets by severity + routing path, builds a monthly trend, computes MTTR", async () => {
    const from = "2026-08-01T00:00:00.000Z";
    const to = "2026-10-01T00:00:00.000Z";

    // Aug: 1 sev1 internal (resolved +2h), 1 sev2 external (open).
    await inc("A", "sev1", "internal", "2026-08-05T00:00:00.000Z", "2026-08-05T02:00:00.000Z");
    await inc("B", "sev2", "external", "2026-08-20T00:00:00.000Z", null);
    // Sep: 2 sev3 internal (one resolved +1h).
    await inc("C", "sev3", "internal", "2026-09-10T00:00:00.000Z", "2026-09-10T01:00:00.000Z");
    await inc("D", "sev3", "internal", "2026-09-15T00:00:00.000Z", null);

    const ins = await buildInsights(new D1Db(env.DB), from, to);
    expect(ins.total_opened).toBe(4);

    const sev = Object.fromEntries(ins.by_severity.map((b) => [b.key, b.count]));
    expect(sev).toEqual({ sev1: 1, sev2: 1, sev3: 2 });
    // sev1 bucket MTTR = 2h = 7200s.
    expect(ins.by_severity.find((b) => b.key === "sev1")?.mttr_seconds).toBe(7200);
    // sev2 has no resolved → null MTTR.
    expect(ins.by_severity.find((b) => b.key === "sev2")?.mttr_seconds).toBeNull();

    const path = Object.fromEntries(ins.by_routing_path.map((b) => [b.key, b.count]));
    expect(path).toEqual({ internal: 3, external: 1, support: 0 });

    // Monthly trend: Aug (1 opened resolved that month, 2 opened) + Sep.
    const aug = ins.by_month.find((m) => m.month === "2026-08");
    const sep = ins.by_month.find((m) => m.month === "2026-09");
    expect(aug?.opened).toBe(2);
    expect(aug?.resolved).toBe(1); // A resolved in Aug
    expect(sep?.opened).toBe(2);
    expect(sep?.resolved).toBe(1); // C resolved in Sep
    // months are chronological
    expect(ins.by_month.map((m) => m.month)).toEqual(["2026-08", "2026-09"]);

    // overall MTTR = mean(7200, 3600) = 5400.
    expect(ins.overall_mttr_seconds).toBe(5400);
  });

  it("computes MTTA (created→identified) overall and per bucket", async () => {
    const from = "2026-08-01T00:00:00.000Z";
    const to = "2026-10-01T00:00:00.000Z";
    // sev1 identified +30m (1800s), sev2 identified +90m (5400s), sev3 never identified.
    await inc("A", "sev1", "internal", "2026-08-05T00:00:00.000Z", null, "2026-08-05T00:30:00.000Z");
    await inc("B", "sev2", "internal", "2026-08-06T00:00:00.000Z", null, "2026-08-06T01:30:00.000Z");
    await inc("C", "sev3", "internal", "2026-08-07T00:00:00.000Z", null, null);

    const ins = await buildInsights(new D1Db(env.DB), from, to);
    // overall MTTA = mean(1800, 5400) = 3600 (C excluded — never identified).
    expect(ins.overall_mtta_seconds).toBe(3600);
    expect(ins.by_severity.find((b) => b.key === "sev1")?.mtta_seconds).toBe(1800);
    expect(ins.by_severity.find((b) => b.key === "sev2")?.mtta_seconds).toBe(5400);
    expect(ins.by_severity.find((b) => b.key === "sev3")?.mtta_seconds).toBeNull();
  });

  it("GET /api/insights requires a session and returns the payload", async () => {
    expect((await SELF.fetch("https://x/api/insights")).status).toBe(401);
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: TEAM, name: "Den" }), SECRET)}`;
    const res = await SELF.fetch("https://x/api/insights?period=all", {
      headers: { Cookie: cookie, accept: "application/json" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { by_severity: unknown[]; by_month: unknown[] };
    expect(Array.isArray(body.by_severity)).toBe(true);
    expect(Array.isArray(body.by_month)).toBe(true);
  });
  it("MTTA ignores an identified_at stamped only by resolving (#521)", async () => {
    const from = "2026-08-01T00:00:00.000Z";
    const to = "2026-10-01T00:00:00.000Z";
    // sev1 resolved straight from investigating at +3m (identified_at == resolved_at),
    // with a first follow-up update at +1m.
    await inc("S", "sev1", "internal", "2026-08-05T00:00:00.000Z", "2026-08-05T00:03:00.000Z", "2026-08-05T00:03:00.000Z");
    for (const [id, at] of [["S0", "00:00"], ["S1", "00:01"], ["S2", "00:03"]]) {
      await env.DB.prepare(
        "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, 'S', 'x', 'investigating', ?)",
      ).bind(id, `2026-08-05T${at}:00.000Z`).run();
    }
    // sev1 skipped to resolved with no follow-up at all: no acknowledgement to count.
    await inc("N", "sev1", "internal", "2026-08-06T00:00:00.000Z", "2026-08-06T00:10:00.000Z", "2026-08-06T00:10:00.000Z");

    const ins = await buildInsights(new D1Db(env.DB), from, to);
    expect(ins.overall_mttr_seconds).toBe((180 + 600) / 2);
    expect(ins.overall_mtta_seconds).toBe(60);
    expect(ins.by_severity.find((b) => b.key === "sev1")?.mtta_seconds).toBe(60);
  });
});
