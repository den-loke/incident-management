import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { ingestAlert } from "../src/oncall/alerts";
import { escalateNew } from "../src/oncall/escalation";
import { buildOncallSection } from "../src/oncall/webApi";
import { __setNotifierSlackClient } from "../src/oncall/notifier";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";
const KEY = "test_webapi_alert";
const RESP = ["U_wa_a", "U_wa_b"];

async function cookie() {
  const s = makeSession({ user_id: "U_WEB", team_id: TEAM, name: "Den" });
  return `${SESSION_COOKIE}=${await signSession(s, SECRET)}`;
}

function get(path: string, c: string | null) {
  return SELF.fetch(`https://example.com${path}`, {
    headers: { accept: "application/json", ...(c ? { Cookie: c } : {}) },
  });
}
function post(path: string, c: string | null, body: unknown) {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(c ? { Cookie: c } : {}) },
    body: JSON.stringify(body),
  });
}

async function seedResponders() {
  let i = 0;
  for (const id of RESP) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, ?, NULL, 1, ?)",
    ).bind(id, id, i++).run();
  }
  await env.DB.prepare(
    "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 1)",
  ).bind(
    "shift_wa_test", RESP[0],
    new Date(Date.now() - 3600_000).toISOString(),
    new Date(Date.now() + 3600_000).toISOString(),
  ).run();
}

async function clean() {
  await env.DB.prepare(
    "DELETE FROM oncall_escalations WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE dedup_key LIKE 'test_webapi_%')",
  ).run();
  await env.DB.prepare("DELETE FROM oncall_alerts WHERE dedup_key LIKE 'test_webapi_%'").run();
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE id LIKE 'shift_wa_%'").run();
  const ph = RESP.map(() => "?").join(",");
  await env.DB.prepare(`DELETE FROM oncall_responders WHERE id IN (${ph})`).bind(...RESP).run();
  await env.DB.prepare("DELETE FROM incidents WHERE name LIKE 'WA_%'").run();
  await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id NOT IN (SELECT id FROM incidents)").run();
}

describe("on-call web section (slice 6)", () => {
  beforeEach(async () => {
    await clean();
    await seedResponders();
    (env as any).ONCALL_FALLBACK_CHANNEL = "C_wa_fallback";
    __setNotifierSlackClient(() => new FakeSlackClient(false));
    __setIncidentClientOverrides({ slack: () => new FakeSlackClient(false), summarizer: () => new FakeSummarizer() });
  });
  afterEach(async () => {
    __setNotifierSlackClient(undefined);
    __resetIncidentClientOverrides();
    delete (env as any).ONCALL_FALLBACK_CHANNEL;
    await clean();
  });

  it("GET /api/oncall requires a session", async () => {
    expect((await get("/api/oncall", null)).status).toBe(401);
  });

  it("buildOncallSection reports who's on now/next, rotation, and open alerts with trail", async () => {
    const out = await ingestAlert(env as any, { title: "WA_disk", dedup_key: KEY, severity: "sev2" });
    if (out.result !== "created") throw new Error("expected created");
    await escalateNew(env as any, out.alert);

    const section = await buildOncallSection(env as any);
    expect(section.now?.id).toBe(RESP[0]);
    expect(section.next?.id).toBe(RESP[1]);
    expect(section.upcoming.length).toBeGreaterThan(0);
    const mine = section.open_alerts.find((a) => a.id === out.alert.id);
    expect(mine).toBeTruthy();
    expect(mine!.trail.length).toBeGreaterThan(0); // escalation row(s) recorded
  });

  it("an override inside a week: the card's current shift is the override and Next is who takes over at its end (#764)", async () => {
    // RESP[1] holds a normal week that started yesterday; RESP[0]'s override (seeded) covers now.
    await env.DB.prepare(
      "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 0)",
    ).bind(
      "shift_wa_base", RESP[1],
      new Date(Date.now() - 24 * 3600_000).toISOString(),
      new Date(Date.now() + 6 * 24 * 3600_000).toISOString(),
    ).run();
    const section = await buildOncallSection(env as any);
    expect(section.now?.id).toBe(RESP[0]);
    expect(section.current_shift?.id).toBe("shift_wa_test");
    expect(section.current_shift?.is_override).toBe(1);
    expect(section.next?.id).toBe(RESP[1]);
    expect(section.next_at).toBe(section.current_shift!.ends_at);
  });

  it("no override: the current shift is the one covering now, not the first upcoming one (#764)", async () => {
    await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = 'shift_wa_test'").run();
    const handOverAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 0)",
    ).bind(
      "shift_wa_base", RESP[0],
      new Date(Date.now() - 3600_000).toISOString(),
      handOverAt,
    ).run();
    await env.DB.prepare(
      "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 0)",
    ).bind(
      "shift_wa_next", RESP[1],
      handOverAt,
      new Date(Date.now() + 9 * 3600_000).toISOString(),
    ).run();
    const section = await buildOncallSection(env as any);
    expect(section.current_shift?.id).toBe("shift_wa_base");
    expect(section.next?.id).toBe(RESP[1]);
    expect(section.next_at).toBe(section.current_shift!.ends_at);
  });

  it("POST ack sets the alert to ack via the session route", async () => {
    const out = await ingestAlert(env as any, { title: "WA_ack", dedup_key: KEY });
    if (out.result !== "created") throw new Error("expected created");
    await escalateNew(env as any, out.alert);

    const c = await cookie();
    const res = await post(`/api/oncall/alerts/${out.alert.id}/ack`, c, {});
    expect(res.status).toBe(200);
    const a = await env.DB.prepare("SELECT status FROM oncall_alerts WHERE id = ?")
      .bind(out.alert.id).first<{ status: string }>();
    expect(a?.status).toBe("ack");
  });

  it("POST ack: 404 for an unknown alert, 'ignored' for one that paged nobody (#469)", async () => {
    const c = await cookie();
    expect((await post(`/api/oncall/alerts/alert_missing/ack`, c, {})).status).toBe(404);

    const out = await ingestAlert(env as any, { title: "WA_external", dedup_key: KEY, route: "external" });
    if (out.result !== "created") throw new Error("expected created");
    const res = await post(`/api/oncall/alerts/${out.alert.id}/ack`, c, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "ignored", reason: "no_open_escalation" });

    const section = await buildOncallSection(env as any);
    const mine = section.open_alerts.find((a) => a.id === out.alert.id);
    expect(mine?.route).toBe("external");
    expect(mine?.trail).toEqual([]);
  });

  it("POST ack: 409 alert_recovered for an alert that already recovered, with no ack recorded (#533)", async () => {
    const out = await ingestAlert(env as any, { title: "WA_recovered", dedup_key: KEY });
    if (out.result !== "created") throw new Error("expected created");
    await escalateNew(env as any, out.alert);
    await ingestAlert(env as any, { title: "WA_recovered", dedup_key: KEY, status: "resolved" });

    const c = await cookie();
    const res = await post(`/api/oncall/alerts/${out.alert.id}/ack`, c, {});
    expect(res.status).toBe(409);
    expect((await res.json() as { error: string }).error).toBe("alert_recovered");

    const acked = await env.DB.prepare("SELECT COUNT(*) AS n FROM oncall_escalations WHERE alert_id = ? AND acked_at IS NOT NULL")
      .bind(out.alert.id).first<{ n: number }>();
    expect(acked?.n).toBe(0);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'alert.ack' AND target_id = ?")
      .bind(out.alert.id).first<{ n: number }>();
    expect(audit?.n).toBe(0);
    const a = await env.DB.prepare("SELECT status FROM oncall_alerts WHERE id = ?")
      .bind(out.alert.id).first<{ status: string }>();
    expect(a?.status).toBe("resolved");
  });

  it("POST promote links an incident (404 for unknown alert)", async () => {
    const out = await ingestAlert(env as any, { title: "WA_promote", dedup_key: KEY, severity: "sev1" });
    if (out.result !== "created") throw new Error("expected created");
    const c = await cookie();

    const res = await post(`/api/oncall/alerts/${out.alert.id}/promote`, c, {});
    expect(res.status).toBe(200);
    const linked = await env.DB.prepare("SELECT incident_id FROM oncall_alerts WHERE id = ?")
      .bind(out.alert.id).first<{ incident_id: string | null }>();
    expect(linked?.incident_id).toBeTruthy();

    expect((await post(`/api/oncall/alerts/alert_missing/promote`, c, {})).status).toBe(404);
    // Promote runs a whole declare (channel, roles, card); on a busy CI runner
    // that has taken just over vitest's 5s default.
  }, 15_000);

  it("refuses maintenance windows that already ended, and over-long titles (#195)", async () => {
    const c = await cookie();
    const past = await post("/api/maintenance", c, {
      title: "Too late",
      starts_at: "2020-01-01T00:00:00Z",
      ends_at: "2020-01-01T01:00:00Z",
    });
    expect(past.status).toBe(400);
    expect(((await past.json()) as { error: string }).error).toBe("already_ended");
    const long = await post("/api/maintenance", c, {
      title: "x".repeat(201),
      starts_at: "2030-01-03T00:00:00Z",
      ends_at: "2030-01-03T01:00:00Z",
    });
    expect(long.status).toBe(400);
  });

  it("maintenance windows must name real components and stay within bounds", async () => {
    const c = await cookie();
    const base = { starts_at: "2030-01-03T00:00:00Z", ends_at: "2030-01-03T01:00:00Z" };
    const err = async (body: object) => {
      const r = await post("/api/maintenance", c, { title: "Bounds", ...base, ...body });
      return [r.status, ((await r.json()) as { error?: string }).error] as const;
    };
    expect(await err({ components: ["cmp_does_not_exist"] })).toEqual([400, "unknown_component"]);
    // A bare string or a non-string entry is refused, not saved as "no components" (#410).
    expect(await err({ components: "cmp_office" })).toEqual([400, "invalid_components"]);
    expect(await err({ components: ["cmp_office", 7] })).toEqual([400, "invalid_components"]);
    expect(await err({ components: { id: "cmp_office" } })).toEqual([400, "invalid_components"]);
    expect(await err({ body: "x".repeat(5001) })).toEqual([400, "body_too_long"]);
    expect(await err({ ends_at: "2031-01-03T00:00:00Z" })).toEqual([400, "window_too_long"]);
    expect(await err({ components: Array.from({ length: 21 }, (_, i) => `c${i}`) })).toEqual([400, "too_many_components"]);
  });

  it("stores maintenance and override times in UTC whatever form was sent (#297)", async () => {
    const c = await cookie();
    // The same instants written with an offset and as a loose date string.
    const m = await post("/api/maintenance", c, {
      title: "Offset window",
      starts_at: "2031-01-02T11:00:00+11:00",
      ends_at: "Jan 2, 2031 03:30 UTC",
    });
    expect(m.status).toBe(201);
    const w = (await m.json()) as { id: string; starts_at: string; ends_at: string };
    expect(w.starts_at).toBe("2031-01-02T00:00:00.000Z");
    expect(w.ends_at).toBe("2031-01-02T03:30:00.000Z");
    const mRow = await env.DB.prepare("SELECT starts_at, ends_at FROM maintenance_windows WHERE id = ?")
      .bind(w.id).first<{ starts_at: string; ends_at: string }>();
    expect(mRow).toEqual({ starts_at: "2031-01-02T00:00:00.000Z", ends_at: "2031-01-02T03:30:00.000Z" });
    await env.DB.prepare("DELETE FROM maintenance_windows WHERE id = ?").bind(w.id).run();

    const o = await post("/api/oncall/overrides", c, {
      responder: RESP[1],
      starts_at: "2031-01-02T11:00:00+11:00",
      ends_at: "2031-01-02T13:00:00+11:00",
    });
    expect(o.status).toBe(201);
    const id = ((await o.json()) as { id: string }).id;
    const oRow = await env.DB.prepare("SELECT starts_at, ends_at FROM oncall_shifts WHERE id = ?")
      .bind(id).first<{ starts_at: string; ends_at: string }>();
    expect(oRow).toEqual({ starts_at: "2031-01-02T00:00:00.000Z", ends_at: "2031-01-02T02:00:00.000Z" });
    await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = ?").bind(id).run();
  });

  it("POST override validates and inserts an is_override shift", async () => {
    const c = await cookie();
    expect((await post("/api/oncall/overrides", null, {})).status).toBe(401);
    expect((await post("/api/oncall/overrides", c, {})).status).toBe(400);
    const start = new Date(Date.now() + 3600_000).toISOString();
    const bad = await post("/api/oncall/overrides", c, { responder: RESP[1], starts_at: start, ends_at: start });
    expect(bad.status).toBe(400); // end not after start

    const ghost = await post("/api/oncall/overrides", c, {
      responder: "U_NOT_IN_ROTATION",
      starts_at: start,
      ends_at: new Date(Date.now() + 7200_000).toISOString(),
    });
    expect(ghost.status).toBe(400); // not a 500 from the foreign key (#195)
    expect(((await ghost.json()) as { error: string }).error).toBe("unknown_responder");

    await env.DB.prepare("UPDATE oncall_responders SET active = 0 WHERE id = ?").bind(RESP[1]).run();
    const inactive = await post("/api/oncall/overrides", c, {
      responder: RESP[1],
      starts_at: start,
      ends_at: new Date(Date.now() + 7200_000).toISOString(),
    });
    expect(inactive.status).toBe(400); // deactivated responders cannot be put on call (#205)
    expect(((await inactive.json()) as { error: string }).error).toBe("inactive_responder");
    await env.DB.prepare("UPDATE oncall_responders SET active = 1 WHERE id = ?").bind(RESP[1]).run();

    const end = new Date(Date.now() + 7200_000).toISOString();
    const ok = await post("/api/oncall/overrides", c, { responder: RESP[1], starts_at: start, ends_at: end });
    expect(ok.status).toBe(201);
    const id = ((await ok.json()) as { id: string }).id;
    const row = await env.DB.prepare("SELECT is_override, responder FROM oncall_shifts WHERE id = ?")
      .bind(id).first<{ is_override: number; responder: string }>();
    expect(row?.is_override).toBe(1);
    expect(row?.responder).toBe(RESP[1]);
    // cleanup this override (not matched by shift_wa_ prefix)
    await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = ?").bind(id).run();
  });
  it("POST override refuses a window that has ended or is longer than 90 days (#477)", async () => {
    const c = await cookie();
    const past = await post("/api/oncall/overrides", c, {
      responder: RESP[1],
      starts_at: "1990-01-01T00:00:00Z",
      ends_at: "1990-01-01T00:01:00Z",
    });
    expect(past.status).toBe(400);
    expect(((await past.json()) as { error: string }).error).toBe("already_ended");

    const day = 24 * 3600_000;
    const long = await post("/api/oncall/overrides", c, {
      responder: RESP[1],
      starts_at: new Date(Date.now() + 3600_000).toISOString(),
      ends_at: new Date(Date.now() + 3600_000 + 91 * day).toISOString(),
    });
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe("window_too_long");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM oncall_shifts WHERE responder = ? AND is_override = 1")
      .bind(RESP[1]).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("an override can be cancelled: a started one ends now, a future one never starts (#477)", async () => {
    const c = await cookie();
    expect((await post("/api/oncall/overrides/shift_wa_test/cancel", null, {})).status).toBe(401);
    expect((await post("/api/oncall/overrides/shift_nope/cancel", c, {})).status).toBe(404);

    // A future override for RESP[1]: listed with its id, then cancelled.
    const start = new Date(Date.now() + 3600_000).toISOString();
    const ok = await post("/api/oncall/overrides", c, {
      responder: RESP[1],
      starts_at: start,
      ends_at: new Date(Date.now() + 7200_000).toISOString(),
    });
    const futureId = ((await ok.json()) as { id: string }).id;
    let section = (await (await get("/api/oncall", c)).json()) as { upcoming: { id: string; is_override: number }[] };
    expect(section.upcoming.some((s) => s.id === futureId && s.is_override === 1)).toBe(true);

    const cf = await post(`/api/oncall/overrides/${futureId}/cancel`, c, {});
    expect(cf.status).toBe(200);
    const futureRow = await env.DB.prepare("SELECT starts_at, ends_at FROM oncall_shifts WHERE id = ?")
      .bind(futureId).first<{ starts_at: string; ends_at: string }>();
    expect(futureRow?.ends_at).toBe(futureRow?.starts_at); // kept, zero length
    section = (await (await get("/api/oncall", c)).json()) as typeof section;
    expect(section.upcoming.some((s) => s.id === futureId)).toBe(false);
    // A second cancel is refused and nothing changes.
    expect((await post(`/api/oncall/overrides/${futureId}/cancel`, c, {})).status).toBe(409);

    // The seeded override (RESP[0], started an hour ago) is on call; ending it hands back.
    const before = (await (await get("/api/oncall", c)).json()) as { now: { id: string } | null };
    expect(before.now?.id).toBe(RESP[0]);
    const cs = await post("/api/oncall/overrides/shift_wa_test/cancel", c, {});
    expect(cs.status).toBe(200);
    const startedRow = await env.DB.prepare("SELECT ends_at FROM oncall_shifts WHERE id = 'shift_wa_test'").first<{ ends_at: string }>();
    expect(Date.parse(startedRow!.ends_at)).toBeLessThanOrEqual(Date.now());
    const after = (await (await get("/api/oncall", c)).json()) as { now: { id: string } | null; upcoming: { id: string }[] };
    expect(after.upcoming.some((s) => s.id === "shift_wa_test")).toBe(false);

    // Base shifts can't be cancelled through this route.
    await env.DB.prepare("INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 0)")
      .bind("shift_wa_base", RESP[1], new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 60_000).toISOString()).run();
    expect((await post("/api/oncall/overrides/shift_wa_base/cancel", c, {})).status).toBe(404);

    const audits = await env.DB.prepare("SELECT target_id, detail FROM audit_log WHERE action = 'oncall.override.cancel' AND target_id IN (?, ?)")
      .bind(RESP[0], RESP[1]).all<{ target_id: string; detail: string }>();
    expect(audits.results.map((r) => JSON.parse(r.detail).shift_id).sort()).toEqual(["shift_wa_test", futureId].sort());
    await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = ?").bind(futureId).run();
  });
});
