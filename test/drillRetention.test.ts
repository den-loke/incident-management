import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { keepDrills, purgeDrills } from "../src/incidents/drills";
import { handlePracticeRequest } from "../src/practice/api";
import type { Env } from "../src/env";
import { keepDrills as keepFromRunner, purgeDrills as purgeFromRunner } from "../scripts/e2e/app";
import type { E2EConfig } from "../scripts/e2e/config";
import { __setDeps } from "../src/clients/deps";

const NOW = "2026-12-03T06:00:00.000Z";
const FUTURE = "2026-12-10T06:00:00.000Z";
const DRILL = "inc_retention_drill";
const REAL = "inc_retention_real";
const EXPIRED = "inc_retention_expired";
const EXACT = "inc_retention_exact";
const UNKEPT = "inc_retention_unkept";
const UNKNOWN = "inc_retention_unknown";
const base = env as unknown as Env;
const headers = { authorization: "Bearer e2e-practice-token", "content-type": "application/json" };

async function seed(id: string, drill = true, keepUntil: string | null = null) {
  await env.DB.prepare(
    `INSERT INTO incidents (id, name, status, created_at, last_updated_at, is_drill, keep_until)
     VALUES (?, ?, 'resolved', ?, ?, ?, ?)`,
  ).bind(id, id, NOW, NOW, drill ? 1 : 0, keepUntil).run();
}

async function row(id: string) {
  return env.DB.prepare("SELECT is_drill, keep_until FROM incidents WHERE id = ?")
    .bind(id).first<{ is_drill: number; keep_until: string | null }>();
}

function callKeep(body: unknown, extraHeaders = headers) {
  return SELF.fetch("https://x/api/practice/drills/keep", {
    method: "POST", headers: extraHeaders, body: JSON.stringify(body),
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __setDeps({ slack: undefined });
  for (const id of [DRILL, REAL, EXPIRED, EXACT, UNKEPT]) {
    await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
});

describe("drill retention", () => {
  it("keeps only drills, defaults to seven days, deduplicates and reports unmatched ids", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    await seed(DRILL);
    await seed(REAL, false);
    const res = await callKeep({ ids: [DRILL, DRILL, REAL, UNKNOWN, UNKNOWN] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      kept: 1, keep_until: FUTURE, unknown_ids: [UNKNOWN], non_drill_ids: [REAL],
    });
    expect(await row(DRILL)).toEqual({ is_drill: 1, keep_until: FUTURE });
    expect(await row(REAL)).toEqual({ is_drill: 0, keep_until: null });
    const audit = await env.DB.prepare("SELECT actor, detail FROM audit_log WHERE action = 'drills.keep' ORDER BY rowid DESC LIMIT 1")
      .first<{ actor: string; detail: string }>();
    expect(audit?.actor).toBe("practice:cleanup");
    expect(JSON.parse(audit!.detail)).toMatchObject({ kept: 1, ids: [DRILL, REAL, UNKNOWN] });
  });

  it("accepts 1–30 days and resets expiry from each request instead of extending the old keep", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    await seed(DRILL, true, FUTURE);
    const res = await callKeep({ ids: [DRILL], days: 30 });
    expect(res.status).toBe(200);
    expect(await row(DRILL)).toMatchObject({ keep_until: "2027-01-02T06:00:00.000Z" });
    const reset = await callKeep({ ids: [DRILL], days: 1 });
    expect(reset.status).toBe(200);
    expect(await row(DRILL)).toMatchObject({ keep_until: "2026-12-04T06:00:00.000Z" });
  });

  it("rejects invalid days and ids without modifying any incident", async () => {
    await seed(DRILL);
    for (const days of [0, -1, 31, 1.5, "7", null, true]) {
      expect((await callKeep({ ids: [DRILL], days })).status).toBe(400);
    }
    for (const body of [null, [], {}, { ids: DRILL }, { ids: [DRILL, 1] }, { ids: [""] }, { ids: [" "] }]) {
      expect((await callKeep(body)).status).toBe(400);
    }
    const malformed = await SELF.fetch("https://x/api/practice/drills/keep", {
      method: "POST", headers, body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(await row(DRILL)).toMatchObject({ keep_until: null });
    expect((await callKeep({ ids: [] })).status).toBe(200);
  });

  it("requires the practice token and test deployment, and accepts only POST", async () => {
    await seed(DRILL);
    for (const authorization of ["", "Bearer wrong-token"]) {
      expect((await callKeep({ ids: [DRILL] }, { ...headers, authorization })).status).toBe(401);
    }
    for (const overrides of [{ DEPLOYMENT_ENV: "production" }, { DEPLOYMENT_ENV: undefined }, { PRACTICE_API_TOKEN: "" }]) {
      const request = new Request("https://x/api/practice/drills/keep", {
        method: "POST", headers, body: JSON.stringify({ ids: [DRILL] }),
      });
      const res = await handlePracticeRequest(request, { ...base, ...overrides }, new URL(request.url));
      expect(res?.status).toBe(404);
    }
    expect((await SELF.fetch("https://x/api/practice/drills/keep", { headers })).status).toBe(405);
    expect(await row(DRILL)).toMatchObject({ keep_until: null });
  });

  it("nightly's no-id purge preserves a kept drill and its channel, but purges expired, exactly-now and null keeps", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    const slack = new FakeSlackClient(true);
    __setDeps({ slack: () => slack });
    await seed(DRILL);
    await seed(REAL, false);
    await seed(EXPIRED, true, "2026-12-02T06:00:00.000Z");
    await seed(EXACT, true, NOW);
    await seed(UNKEPT);
    await env.DB.prepare("INSERT INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)")
      .bind("C_RETENTION_KEPT", DRILL, DRILL).run();
    // Exercise the E2E helpers against the real Worker router without network.
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input, init));
    vi.stubGlobal("fetch", fetchMock);
    const cfg = { baseUrl: "https://x", practiceToken: "e2e-practice-token" } as E2EConfig;
    expect(await keepFromRunner(cfg, [DRILL])).toMatchObject({ kept: 1, keep_until: FUTURE });
    await purgeFromRunner(cfg); // run.ts --purge-before calls exactly this, without ids.
    expect(JSON.parse(fetchMock.mock.calls[1][1]!.body as string)).toEqual({});
    expect(await row(DRILL)).toMatchObject({ keep_until: FUTURE });
    expect(slack.archived).not.toContain("C_RETENTION_KEPT");
    expect(await env.DB.prepare("SELECT channel FROM incident_channels WHERE incident_id = ?").bind(DRILL).first()).not.toBeNull();
    for (const id of [EXPIRED, EXACT, UNKEPT]) expect(await row(id)).toBeNull();
    expect(await row(REAL)).toMatchObject({ is_drill: 0, keep_until: null });
    // A later nightly run removes the drill when its keep expires.
    vi.mocked(Date.now).mockReturnValue(Date.parse(FUTURE));
    await purgeFromRunner(cfg);
    expect(await row(DRILL)).toBeNull();
    expect(slack.archived).toContain("C_RETENTION_KEPT");
  });

  it("explicit-id purge removes a future-kept drill but never a real incident", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
    await seed(DRILL, true, FUTURE);
    await seed(REAL, false);
    expect(await purgeDrills(base, new FakeSlackClient(true), [DRILL, REAL])).toMatchObject({ incidents: 1 });
    expect(await row(DRILL)).toBeNull();
    expect(await row(REAL)).not.toBeNull();
  });

  it("an explicit empty list purges nothing, and keep never changes a non-drill", async () => {
    await seed(DRILL);
    await seed(REAL, false);
    expect(await keepDrills(base, [REAL])).toMatchObject({ kept: 0, non_drill_ids: [REAL] });
    expect(await row(REAL)).toMatchObject({ keep_until: null });
    expect(await purgeDrills(base, new FakeSlackClient(true), [])).toMatchObject({ incidents: 0 });
    expect(await row(DRILL)).not.toBeNull();
  });
});
