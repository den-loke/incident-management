// Drill vs real is decided in one place for anything that reaches outside the
// incident (src/incidents/drillPolicy.ts). Unknown must be the safe answer.
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { incidentKind, mayReach, onCallFor } from "../src/incidents/drillPolicy";

const REAL = "inc_drillpolicy_real";
const DRILL = "inc_drillpolicy_drill";
const RESP = "UDRILLPOL01";

async function clean() {
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = 'shift_drillpolicy'").run();
  await env.DB.prepare("DELETE FROM oncall_responders WHERE id = ?").bind(RESP).run();
  await env.DB.prepare("DELETE FROM incidents WHERE id IN (?, ?)").bind(REAL, DRILL).run();
}

describe("drill policy", () => {
  beforeAll(async () => {
    await clean();
    const now = new Date().toISOString();
    for (const [id, drill] of [[REAL, 0], [DRILL, 1]] as const) {
      await env.DB.prepare("INSERT INTO incidents (id, name, status, created_at, is_drill) VALUES (?, ?, 'investigating', ?, ?)")
        .bind(id, id, now, drill)
        .run();
    }
    // A real engineer on call right now: the thing a drill must never name.
    await env.DB.prepare("INSERT INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, 'Real Engineer', NULL, 1, 0)").bind(RESP).run();
    await env.DB.prepare("INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES ('shift_drillpolicy', ?, ?, ?, 1)")
      .bind(RESP, new Date(Date.now() - 3600e3).toISOString(), new Date(Date.now() + 3600e3).toISOString())
      .run();
  });
  afterAll(clean);

  it("reads the kind; an unreadable incident is unknown", async () => {
    expect(await incidentKind(env as any, REAL)).toBe("real");
    expect(await incidentKind(env as any, DRILL)).toBe("drill");
    expect(await incidentKind(env as any, "inc_missing")).toBeNull();
  });

  it("outside systems: drills and unknowns never reach Jira or the real Statuspage", () => {
    const real = {} as any;
    const standIn = { STATUSPAGE_API_BASE: "https://mock.test" } as any;
    expect(mayReach(real, "real", "jira")).toBe(true);
    expect(mayReach(real, "real", "statuspage")).toBe(true);
    expect(mayReach(real, "drill", "jira")).toBe(false);
    expect(mayReach(real, "drill", "statuspage")).toBe(false);
    expect(mayReach(standIn, "drill", "statuspage")).toBe(true); // practising the prompt against a mock
    expect(mayReach(standIn, "drill", "jira")).toBe(false);
    expect(mayReach(standIn, null, "statuspage")).toBe(false);
  });

  it("on call: a real incident gets the real rotation", async () => {
    expect((await onCallFor(env as any, REAL))?.id).toBe(RESP);
  });

  it("on call: a drill never gets the real rotation", async () => {
    expect((await onCallFor(env as any, DRILL))?.id).not.toBe(RESP);
  });

  it("on call: an unknown incident (e.g. a purged drill) names nobody", async () => {
    // This used to read as "not a drill" and name the real on-call engineer.
    expect(await onCallFor(env as any, "inc_missing")).toBeNull();
  });
});
