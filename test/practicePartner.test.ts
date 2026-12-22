import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setNotifierSlackClient } from "../src/oncall/notifier";
import { FakeSlackClient } from "../src/clients/fakeSlack";

const TOKEN = "e2e-practice-token"; // matches vitest.config.ts binding
const URL_ = "https://example.com/api/practice/partners/status";
const ID = "e2e-practice-partner-test";
const KEY = `partner:${ID}`;

function post(body: unknown, token: string | null = TOKEN) {
  return SELF.fetch(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function alertStatus(): Promise<string | null> {
  const r = await env.DB.prepare("SELECT status FROM oncall_alerts WHERE dedup_key = ? ORDER BY rowid DESC LIMIT 1")
    .bind(KEY)
    .first<{ status: string }>();
  return r?.status ?? null;
}

async function clean() {
  await env.DB.prepare("DELETE FROM oncall_alerts WHERE dedup_key = ?").bind(KEY).run();
  await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(KEY).run();
}

describe("practice API: partner status", () => {
  beforeEach(async () => {
    await clean();
    __setNotifierSlackClient(() => new FakeSlackClient(true));
  });
  afterEach(() => __setNotifierSlackClient(undefined));
  afterAll(clean);

  it("requires the practice token", async () => {
    const res = await post({ id: ID, name: "P", indicator: "major" }, null);
    expect(res.status).toBe(401);
  });

  it("only accepts e2e- partner ids and known indicators", async () => {
    expect((await post({ id: "acme_pos", name: "Acme", indicator: "major" })).status).toBe(400);
    expect((await post({ id: ID, name: "P", indicator: "on fire" })).status).toBe(400);
    expect((await post({ id: ID, name: "", indicator: "major" })).status).toBe(400);
    expect(await alertStatus()).toBeNull();
  });

  it("fires, dedupes and recovers through the partner monitor path, audited", async () => {
    const fire = await post({ id: ID, name: "[E2E] Partner", indicator: "major", description: "Major outage" });
    expect(fire.status).toBe(200);
    expect(await fire.json()).toEqual({ result: "firing" });
    expect(await alertStatus()).toBe("firing");
    const row = await env.DB.prepare("SELECT route, severity, title FROM oncall_alerts WHERE dedup_key = ?")
      .bind(KEY)
      .first<{ route: string; severity: string; title: string }>();
    expect(row).toEqual({ route: "external", severity: "sev2", title: "[E2E] Partner: Major outage" });

    expect(await (await post({ id: ID, name: "[E2E] Partner", indicator: "major" })).json()).toEqual({ result: "firing" });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM oncall_alerts WHERE dedup_key = ?").bind(KEY).first<{ n: number }>();
    expect(n?.n).toBe(1);

    expect(await (await post({ id: ID, name: "[E2E] Partner", indicator: "none" })).json()).toEqual({ result: "recovered" });
    expect(await alertStatus()).toBe("resolved");

    const audit = await env.DB.prepare("SELECT actor, action FROM audit_log WHERE target_id = ?").bind(KEY).all();
    expect(audit.results.length).toBe(3);
    expect(audit.results[0]).toMatchObject({ actor: "practice:partner", action: "partner.status" });
  });
});
