import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestAlert } from "../src/oncall/alerts";
import { escalateNew, sweepEscalations, ackAlert, ackAlertBySlackMessage } from "../src/oncall/escalation";
import { __setNotifierSlackClient } from "../src/oncall/notifier";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import type { Env } from "../src/env";

const KEY = "test_esc_disk";
const RESP = ["U_esc_a", "U_esc_b", "U_esc_c"];
const FALLBACK = "C_esc_fallback";

async function seedResponders() {
  let i = 0;
  for (const id of RESP) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, ?, NULL, 1, ?)",
    ).bind(id, id, i++).run();
  }
  // A wide override makes whoIsOnCall deterministic (RESP[0] is primary now).
  await env.DB.prepare(
    "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 1)",
  ).bind(
    "shift_esc_test", RESP[0],
    new Date(Date.now() - 3600_000).toISOString(),
    new Date(Date.now() + 3600_000).toISOString(),
  ).run();
}

async function clean() {
  await env.DB.prepare("DELETE FROM oncall_escalations WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE dedup_key LIKE 'test_esc_%')").run();
  await env.DB.prepare("DELETE FROM oncall_alerts WHERE dedup_key LIKE 'test_esc_%'").run();
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = 'shift_esc_test'").run();
  const ph = RESP.map(() => "?").join(",");
  await env.DB.prepare(`DELETE FROM oncall_responders WHERE id IN (${ph})`).bind(...RESP).run();
}

async function newAlert() {
  const out = await ingestAlert(env as any, { title: "Disk full", dedup_key: KEY, severity: "sev1" });
  if (out.result !== "created") throw new Error("expected created");
  return out.alert;
}

async function levels(alertId: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    "SELECT level FROM oncall_escalations WHERE alert_id = ? ORDER BY fired_at",
  ).bind(alertId).all<{ level: number }>();
  return (results ?? []).map((r) => r.level);
}

async function deliveries(alertId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT delivery_status FROM oncall_escalations WHERE alert_id = ? ORDER BY fired_at",
  ).bind(alertId).all<{ delivery_status: string }>();
  return (results ?? []).map((r) => r.delivery_status);
}

// Backdate the newest escalation row so the sweep sees it as timed-out.
async function backdate(alertId: string, minutesAgo: number) {
  const iso = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  await env.DB.prepare(
    "UPDATE oncall_escalations SET fired_at = ? WHERE alert_id = ? AND fired_at = (SELECT MAX(fired_at) FROM oncall_escalations WHERE alert_id = ?)",
  ).bind(iso, alertId, alertId).run();
}

describe("on-call escalation ladder", () => {
  beforeEach(async () => {
    await clean();
    await seedResponders();
    (env as any).ONCALL_FALLBACK_CHANNEL = FALLBACK;
    (env as any).ONCALL_ACK_TIMEOUT_MIN = "10";
    (env as any).ONCALL_MANAGER = "U_manager";
    __setNotifierSlackClient(() => new FakeSlackClient(false));
  });
  afterEach(async () => {
    __setNotifierSlackClient(undefined);
    await clean();
  });

  it.each([
    ["test", undefined, 10_000],
    ["test", "10", 10_000],
    ["test", "2", 2_000],
    ["production", "10", 600_000],
    [undefined, "10", 600_000],
  ] as const)("uses the exact ack-timeout boundary in %s with timeout %s", async (deployment, timeout, duration) => {
    const timerEnv = {
      ...env, DEPLOYMENT_ENV: deployment, TIME_SCALE: "60", ONCALL_ACK_TIMEOUT_MIN: timeout,
    } as Env;
    const alert = await newAlert();
    await escalateNew(timerEnv, alert);
    const row = await env.DB.prepare("SELECT fired_at FROM oncall_escalations WHERE alert_id = ?")
      .bind(alert.id).first<{ fired_at: string }>();
    const firedAt = new Date(row!.fired_at).getTime();
    expect((await sweepEscalations(timerEnv, new Date(firedAt + duration - 1))).escalated).toBe(0);
    expect(await levels(alert.id)).toEqual([0]);
    expect((await sweepEscalations(timerEnv, new Date(firedAt + duration))).escalated).toBe(1);
    expect(await levels(alert.id)).toEqual([0, 1]);
  });

  it("escalateNew fires level 0 to the primary on-call", async () => {
    const alert = await newAlert();
    await escalateNew(env as any, alert);
    expect(await levels(alert.id)).toEqual([0]);
    const row = await env.DB.prepare(
      "SELECT target, channel FROM oncall_escalations WHERE alert_id = ?",
    ).bind(alert.id).first<{ target: string; channel: string }>();
    expect(row?.target).toBe(RESP[0]);
    expect(row?.channel).toBe("slack");
  });

  it("records delivery_status 'delivered' when the Slack page succeeds", async () => {
    const alert = await newAlert();
    await escalateNew(env as any, alert);
    expect(await deliveries(alert.id)).toEqual(["delivered"]);
  });

  it("records delivery_status 'failed' when the Slack page throws (row still written, ladder advances)", async () => {
    // A Slack client that throws on postBlocks. Previously this bubbled up and no
    // row was written; now it must persist a 'failed' row instead of vanishing.
    __setNotifierSlackClient(
      () =>
        ({
          async createChannel() { return "C_x"; },
          async postMessage() { return "1.0"; },
          async postBlocks() { throw new Error("slack down"); },
          async addReaction() {},
          async viewsPublish() {},
          async viewsOpen() {},
          async inviteToChannel() {},
          async history() { return []; },
        }) as any,
    );
    const alert = await newAlert();
    await escalateNew(env as any, alert);
    expect(await levels(alert.id)).toEqual([0]); // row still written
    expect(await deliveries(alert.id)).toEqual(["failed"]);
  });

  it("sweep advances L0->L1->L2 on successive timeouts, terminal at L2", async () => {
    const alert = await newAlert();
    await escalateNew(env as any, alert);
    expect((await sweepEscalations(env as any)).escalated).toBe(0); // not timed out

    await backdate(alert.id, 11);
    expect((await sweepEscalations(env as any)).escalated).toBe(1);
    expect(await levels(alert.id)).toEqual([0, 1]);

    await backdate(alert.id, 11);
    expect((await sweepEscalations(env as any)).escalated).toBe(1);
    expect(await levels(alert.id)).toEqual([0, 1, 2]);

    await backdate(alert.id, 11);
    expect((await sweepEscalations(env as any)).escalated).toBe(0); // L2 terminal
    expect(await levels(alert.id)).toEqual([0, 1, 2]);
  });

  async function l1Target(alertId: string): Promise<string | undefined> {
    const row = await env.DB.prepare(
      "SELECT target FROM oncall_escalations WHERE alert_id = ? AND level = 1 LIMIT 1",
    ).bind(alertId).first<{ target: string }>();
    return row?.target;
  }

  it.each([
    ["handover to the second responder", RESP[1]],
    ["handover to the third responder", RESP[2]],
  ])("pages whoever is now on call when on-call changed hands (%s) (#675)", async (_n, now) => {
    const alert = await newAlert();
    await escalateNew(env as any, alert); // pages RESP[0]
    await env.DB.prepare("UPDATE oncall_shifts SET responder = ? WHERE id = 'shift_esc_test'").bind(now).run();
    await backdate(alert.id, 11);
    await sweepEscalations(env as any);
    expect(await l1Target(alert.id)).toBe(now);
  });

  it("with no handover, level 1 is still the next responder in rotation (#675)", async () => {
    const alert = await newAlert();
    await escalateNew(env as any, alert);
    await backdate(alert.id, 11);
    await sweepEscalations(env as any);
    expect(await l1Target(alert.id)).toBe(RESP[1]);
  });

  it("ack stops the ladder and sets the alert to ack", async () => {
    const alert = await newAlert();
    await escalateNew(env as any, alert);
    const out = await ackAlert(env as any, alert.id, "U_whoever");
    expect(out).toEqual({ result: "acked", alertId: alert.id });

    await backdate(alert.id, 11);
    expect((await sweepEscalations(env as any)).escalated).toBe(0);

    const a = await env.DB.prepare("SELECT status FROM oncall_alerts WHERE id = ?")
      .bind(alert.id).first<{ status: string }>();
    expect(a?.status).toBe("ack");
  });

  it("a ✅ reaction on the Slack page acks its alert (page ts is the row's provider_sid)", async () => {
    const fake = new FakeSlackClient(false);
    __setNotifierSlackClient(() => fake);
    const alert = await newAlert();
    await escalateNew(env as any, alert);
    const pageTs = fake.postedBlocks.at(-1)!.ts;
    const row = await env.DB.prepare("SELECT provider_sid FROM oncall_escalations WHERE alert_id = ?")
      .bind(alert.id).first<{ provider_sid: string }>();
    expect(row?.provider_sid).toBe(pageTs);

    expect(await ackAlertBySlackMessage(env as any, "1.000", "U_x")).toEqual({ result: "ignored", reason: "no_open_escalation" });
    const out = await ackAlertBySlackMessage(env as any, pageTs, "U_reactor");
    expect(out.result).toBe("acked");
    const a = await env.DB.prepare("SELECT status FROM oncall_alerts WHERE id = ?").bind(alert.id).first<{ status: string }>();
    expect(a?.status).toBe("ack");
  });

  it("ack is idempotent / no-ops when already acked", async () => {
    const alert = await newAlert();
    await escalateNew(env as any, alert);
    await ackAlert(env as any, alert.id, "U_first");
    const second = await ackAlert(env as any, alert.id, "U_second");
    expect(second).toEqual({ result: "ignored", reason: "already_acked" });
  });

  it("empty rotation with no fallback channel does not error", async () => {
    await clean();
    delete (env as any).ONCALL_FALLBACK_CHANNEL;
    const out = await ingestAlert(env as any, { title: "Orphan", dedup_key: KEY });
    if (out.result !== "created") throw new Error("expected created");
    await escalateNew(env as any, out.alert); // must not throw
    expect(await levels(out.alert.id)).toEqual([]); // nowhere to page
    await env.DB.prepare("DELETE FROM oncall_alerts WHERE id = ?").bind(out.alert.id).run();
  });
});
