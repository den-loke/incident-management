import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { openIncidentsAnswer } from "../src/slack/eventRouter";
import { D1Db } from "../src/status/d1";

// The list behind "what other incidents are open?" asked inside an incident
// channel (#299). Rows are this file's own; nothing else is touched.
const REAL = "INC-29901";
const DRILL_A = "INC-29902";
const DRILL_B = "INC-29903";
const DONE = "INC-29904";

describe("openIncidentsAnswer with otherThan (#299)", () => {
  const db = new D1Db(env.DB);

  beforeAll(async () => {
    const ins =
      "INSERT OR IGNORE INTO incidents (id, name, status, created_at, resolved_at, is_drill) VALUES (?, ?, ?, ?, ?, ?)";
    await env.DB.prepare(ins).bind(REAL, "Checkout errors", "investigating", "2026-10-01T01:00:00Z", null, 0).run();
    await env.DB.prepare(ins).bind(DRILL_A, "Drill one", "investigating", "2026-10-01T02:00:00Z", null, 1).run();
    await env.DB.prepare(ins).bind(DRILL_B, "Drill two", "monitoring", "2026-10-01T03:00:00Z", null, 1).run();
    await env.DB.prepare(ins).bind(DONE, "Old outage", "resolved", "2026-09-01T01:00:00Z", "2026-09-01T02:00:00Z", 0).run();
  });

  it("from a real incident's channel: drills and the incident itself are left out", async () => {
    const answer = await openIncidentsAnswer(env as any, db, { otherThan: REAL });
    expect(answer).toContain(`No other incidents are open right now; ${REAL} is the only one.`);
    expect(answer).not.toContain(DRILL_A);
    expect(answer).not.toContain(DRILL_B);
    expect(answer).not.toContain("/incident declare");
  });

  it("from a drill's channel: the real incident and the other drill are listed, the drill marked", async () => {
    const answer = await openIncidentsAnswer(env as any, db, { otherThan: DRILL_A });
    expect(answer).toContain("2 other incidents are open right now");
    expect(answer).toContain(REAL);
    expect(answer).toMatch(new RegExp(`${DRILL_B}.*\\(drill\\)`));
    expect(answer).not.toMatch(new RegExp(`${REAL}.*\\(drill\\)`));
    expect(answer).not.toContain(DRILL_A);
    expect(answer).not.toContain(DONE);
  });

  it("from a resolved incident's channel: does not call it the only open one", async () => {
    const answer = await openIncidentsAnswer(env as any, db, { otherThan: DONE });
    expect(answer).toContain("1 other incident is open right now");
    expect(answer).toContain(REAL);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(REAL).run();
    const none = await openIncidentsAnswer(env as any, db, { otherThan: DONE });
    expect(none).toContain("No other incidents are open right now.");
    expect(none).not.toContain("is the only one");
    await env.DB.prepare("UPDATE incidents SET status = 'investigating' WHERE id = ?").bind(REAL).run();
  });

  it("outside any incident channel nothing changes: drills stay out (#188)", async () => {
    const answer = await openIncidentsAnswer(env as any, db);
    expect(answer).toContain("1 incident is open right now");
    expect(answer).toContain(REAL);
    expect(answer).not.toContain(DRILL_B);
  });
});
