import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { escalateNew, sweepEscalations, ackAlert } from "../src/oncall/escalation";
import { __setNotifierSlackClient, __setNotifierTwilioClient } from "../src/oncall/notifier";
import { insertIncidentPage } from "../src/oncall/alertStore";
import { pageState, pageLine, escalationStates, cardPagingLines, incidentPaging } from "../src/oncall/pagingStatus";
import { __setDashboardSlackClient, dashboardBlocks } from "../src/incidents/dashboard";
import { acknowledgeEscalation } from "../src/incidents/escalate";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeTwilioClient } from "../src/clients/twilio";
import type { AlertRow } from "../src/oncall/alerts";
import type { Env } from "../src/env";

// Paging visibility (#637): one status line per page that updates itself,
// failed texts and calls shown, timeline lines for each step and answer, the
// pinned card while a page is open, the web incident page and Claude.
const E = env as unknown as Env;
const INC = "INC-PGV1";
const CH = "C_PGV_1";
const RESP = ["U0PGVAAA1", "U0PGVBBB2"];
const SHIFT = "shift_pgv_test";
let slack: FakeSlackClient;

class FailingSms extends FakeTwilioClient {
  async sendSms(): Promise<string> {
    throw new Error("twilio 400");
  }
}

async function seed() {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO incidents (id, name, status, severity, routing_path, created_at) VALUES (?, 'Paging visibility', 'investigating', 'sev1', 'internal', ?)",
  ).bind(INC, new Date().toISOString()).run();
  await env.DB.prepare("INSERT OR IGNORE INTO incident_channels (incident_id, channel, do_id) VALUES (?, ?, 'do_pgv')").bind(INC, CH).run();
  await env.DB.prepare("INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, 'A', '+61400000071', 1, 0)").bind(RESP[0]).run();
  await env.DB.prepare("INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, 'B', '+61400000072', 1, 1)").bind(RESP[1]).run();
  await env.DB.prepare("INSERT OR REPLACE INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 1)")
    .bind(SHIFT, RESP[0], new Date(Date.now() - 3600_000).toISOString(), new Date(Date.now() + 3600_000).toISOString()).run();
}
async function clean() {
  await env.DB.prepare("DELETE FROM oncall_alert_messages WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE incident_id = ?)").bind(INC).run();
  await env.DB.prepare("DELETE FROM oncall_escalations WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE incident_id = ?)").bind(INC).run();
  await env.DB.prepare("DELETE FROM oncall_alerts WHERE incident_id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(INC).run();
}
const timeline = async () =>
  ((await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? ORDER BY created_at").bind(INC).all<{ body: string }>()).results ?? []).map((r) => r.body);

beforeEach(async () => {
  await clean();
  await seed();
  slack = new FakeSlackClient();
  __setNotifierSlackClient(() => slack);
  __setDashboardSlackClient(() => slack);
  (env as any).ONCALL_ACK_TIMEOUT_MIN = "10";
  (env as any).ONCALL_TWILIO_FROM = "+61400009999";
});
afterEach(() => {
  __setNotifierSlackClient(undefined);
  __setNotifierTwilioClient(undefined);
  __setDashboardSlackClient(undefined);
});
afterAll(async () => {
  await clean();
  await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = ?").bind(SHIFT).run();
  await env.DB.prepare(`DELETE FROM oncall_responders WHERE id IN (?, ?)`).bind(...RESP).run();
});

describe("paging status text (#637)", () => {
  const alert = { id: "a1", source: "lead_unclaimed", title: "t", status: "firing", received_at: "2026-12-24T01:00:00Z" };
  const row = (level: number, target: string, channel: string, at: string, ok = true, acked?: [string, string]) => ({
    alert_id: "a1", level, target, channel, fired_at: at, delivery_status: ok ? "delivered" : "failed", acked_at: acked?.[1] ?? null, acked_by: acked?.[0] ?? null,
  });

  it("shows each step, failed deliveries and that nobody has answered", () => {
    const p = pageState(alert, [
      row(0, "U0AAA1111", "slack", "2026-12-24T01:00:00Z"),
      row(0, "U0AAA1111", "sms", "2026-12-24T01:00:00Z", false),
      row(1, "U0BBB2222", "slack", "2026-12-24T01:10:00Z"),
      row(1, "U0BBB2222", "voice", "2026-12-24T01:10:00Z"),
    ]);
    expect(p).toMatchObject({ kind: "lead", open: true, failed_deliveries: 1 });
    const line = pageLine(p);
    expect(line).toContain("*Engineering Lead page:* <@U0AAA1111>");
    expect(line).toContain("*text failed*");
    expect(line).toContain("→ <@U0BBB2222>");
    expect(line).toContain("(Slack, call)");
    expect(line).toContain("nobody has acknowledged yet");
  });

  it("shows who acknowledged, and the channel broadcast", () => {
    const p = pageState({ ...alert, source: "drill", status: "ack" }, [
      row(0, "U0AAA1111", "slack", "2026-12-24T01:00:00Z"),
      row(2, "C0CHAN111", "slack", "2026-12-24T01:20:00Z", true, ["U0CCC3333", "2026-12-24T01:21:00Z"]),
    ]);
    expect(p.open).toBe(false);
    const line = pageLine(p);
    expect(line).toContain("everyone in the channel");
    expect(line).toContain("acknowledged by <@U0CCC3333>");
    expect(pageLine(p, { outcome: false })).not.toContain("acknowledged by");
    expect(cardPagingLines({ pages: [p], escalations: [] })).toEqual([]);
  });

  it("follows escalations to named people: waiting, answered, failed, already here", () => {
    const at = new Date().toISOString();
    const es = escalationStates([
      { at, actor: "slack:U0FROM111", action: "incident.escalate", detail: JSON.stringify({ target: "U0WAIT111", delivered: true }) },
      { at, actor: "slack:U0FROM111", action: "incident.escalate", detail: JSON.stringify({ target: "U0ANSW111", delivered: true }) },
      { at, actor: "slack:U0ANSW111", action: "incident.escalate.ack", detail: null },
      { at, actor: "slack:U0FROM111", action: "incident.escalate", detail: JSON.stringify({ target: "U0FAIL111", delivered: false }) },
      { at, actor: "slack:U0FROM111", action: "incident.escalate", detail: JSON.stringify({ target: "U0HERE111", delivered: true, present: true }) },
    ]);
    expect(es.map((e) => [e.target, e.status])).toEqual([
      ["U0WAIT111", "waiting"],
      ["U0ANSW111", "answered"],
      ["U0FAIL111", "failed"],
      ["U0HERE111", "here"],
    ]);
    const card = cardPagingLines({ pages: [], escalations: es });
    expect(card).toHaveLength(1);
    expect(card[0]).toContain("<@U0WAIT111>");
    expect(card[0]).toContain("no answer yet");
  });

  it("an answer marks every earlier waiting escalation to that person as answered (#663)", () => {
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    const esc = (ms: number, from: string, target: string) => ({ at: iso(ms), actor: `slack:${from}`, action: "incident.escalate", detail: JSON.stringify({ target, delivered: true }) });
    const es = escalationStates([
      esc(-4 * 3600_000, "U0FROM111", "U0ANSW111"), // too old to count as answered by this arrival
      esc(-5_000, "U0FROM111", "U0ANSW111"),
      esc(-3_000, "U0FROM222", "U0ANSW111"),
      esc(-2_000, "U0FROM111", "U0OTHER11"),
      { at: iso(0), actor: "slack:U0ANSW111", action: "incident.escalate.ack", detail: null },
    ]);
    expect(es.map((e) => [e.target, e.from, e.status])).toEqual([
      ["U0ANSW111", "U0FROM111", "waiting"],
      ["U0ANSW111", "U0FROM111", "answered"],
      ["U0ANSW111", "U0FROM222", "answered"],
      ["U0OTHER11", "U0FROM111", "waiting"],
    ]);
    const card = cardPagingLines({ pages: [], escalations: es }, now);
    expect(card).toHaveLength(1);
    expect(card[0]).toContain("<@U0OTHER11>");
  });

  it("the card shows a Paging section only while something is open", () => {
    const base = { incidentId: INC, name: "x", severity: "sev1", routingPath: "internal", holders: {} } as const;
    const text = (s: object) => JSON.stringify(dashboardBlocks({ ...base, ...s } as never));
    expect(text({ status: "investigating", paging: ["*On-call page:* <@U0AAA1111>"] })).toContain("*Paging*");
    expect(text({ status: "investigating", paging: [] })).not.toContain("*Paging*");
    expect(text({ status: "resolved", paging: ["x"] })).not.toContain("*Paging*");
  });
});

describe("paging an incident (#637)", () => {
  it("puts each step, failed texts and the acknowledgement on the timeline, the page message and the card", async () => {
    __setNotifierTwilioClient(() => new FailingSms());
    const id = `alert_pgv_${crypto.randomUUID()}`;
    // attachedBy = who asked for the page, as a drill page records it: their own ack still shows (#637).
    await insertIncidentPage(E, { id, source: "lead_unclaimed", title: "INC needs a lead", body: "b", severity: "sev1", receivedAt: new Date().toISOString(), incidentId: INC, attachedBy: RESP[1], isDrill: false });
    const alert = (await env.DB.prepare("SELECT * FROM oncall_alerts WHERE id = ?").bind(id).first<AlertRow>())!;
    await escalateNew(E, alert);
    expect(await timeline()).toContain(`Page to <@${RESP[0]}> not delivered by text.`);
    // The page message got its status line, with the failure in it.
    const upd = slack.updated.filter((u) => u.channel === CH && JSON.stringify(u.blocks).includes("Paged:")).pop();
    expect(JSON.stringify(upd!.blocks)).toContain("*text failed*");
    // The pinned card isn't posted in this test (no dashboard ts), so check the state it reads.
    expect(cardPagingLines(await incidentPaging(E, INC))[0]).toContain("nobody has acknowledged yet");

    // Nobody acks: the page moves on to the next person.
    await env.DB.prepare("UPDATE oncall_escalations SET fired_at = ? WHERE alert_id = ?").bind(new Date(Date.now() - 11 * 60_000).toISOString(), id).run();
    await sweepEscalations(E);
    expect(await timeline()).toContain(`Page moved on to <@${RESP[1]}>: nobody acknowledged after 10 min.`);
    const moved = slack.updated.filter((u) => u.channel === CH).pop();
    expect(JSON.stringify(moved!.blocks)).toContain(`→ <@${RESP[1]}>`);

    await ackAlert(E, id, RESP[1]);
    expect(await timeline()).toContain(`<@${RESP[1]}> acknowledged the page.`);
    const paging = await incidentPaging(E, INC);
    expect(paging.pages[0]).toMatchObject({ open: false, acknowledged: { by: RESP[1] } });
    expect(paging.pages[0].steps).toHaveLength(2);
    expect(cardPagingLines(paging)).toEqual([]);
    // Acknowledging never makes anyone the lead.
    const lead = await env.DB.prepare("SELECT 1 FROM incident_roles WHERE incident_id = ?").bind(INC).first();
    expect(lead).toBeNull();
  });

  it("an answered escalation reaches the timeline", async () => {
    await env.DB.prepare("INSERT INTO audit_log (at, actor, action, target_type, target_id, detail, source) VALUES (?, 'slack:U0FROM111', 'incident.escalate', 'incident', ?, ?, 'slack')")
      .bind(new Date().toISOString(), INC, JSON.stringify({ target: "U0ESCTGT1", delivered: true })).run();
    expect(await acknowledgeEscalation(E, slack, INC, CH, "U0ESCTGT1")).toBe(true);
    expect(await timeline()).toContain("<@U0ESCTGT1> answered the escalation and is here.");
  });

  it("the web incident page reads the paging state", async () => {
    const id = `alert_pgv_${crypto.randomUUID()}`;
    await insertIncidentPage(E, { id, source: "drill", title: "drill page", body: "b", severity: "sev1", receivedAt: new Date().toISOString(), incidentId: INC, attachedBy: null, isDrill: false });
    await escalateNew(E, (await env.DB.prepare("SELECT * FROM oncall_alerts WHERE id = ?").bind(id).first<AlertRow>())!);
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U0WEBPGV1", team_id: "T_E2E", name: "Pat" }), "e2e-signing-secret")}`;
    const res = await SELF.fetch(`https://x/api/incidents/${INC}/paging`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { paging: { pages: { kind: string; open: boolean }[] } };
    expect(body.paging.pages).toEqual([expect.objectContaining({ kind: "drill", open: true })]);
  });
});
