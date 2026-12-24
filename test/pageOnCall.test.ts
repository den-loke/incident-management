import { env } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { pageOnCallForIncident, onCallPageText } from "../src/incidents/onCallPage";
import { escalateToUser } from "../src/incidents/escalate";
import { escalateModalView, submitControlModal, __setControlsSlackClient, ESCALATE_MODAL_CALLBACK } from "../src/incidents/controls";
import { ackAlert } from "../src/oncall/escalation";
import { __setNotifierSlackClient, __setNotifierTwilioClient } from "../src/oncall/notifier";
import { __setDashboardSlackClient, dashboardBlocks, PAGE_ONCALL_ACTION } from "../src/incidents/dashboard";
import { incidentPaging, escalationLine } from "../src/oncall/pagingStatus";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeTwilioClient } from "../src/clients/twilio";
import type { Env } from "../src/env";

// Page on-call from the card, and Escalate that can also text and call (#641).
// Only test doubles: nobody real is texted or called.
const E = env as unknown as Env;
const ONCALL = "U0POCPRIM1";
const ESC_PHONE = "U0POCPHON1";
const ESC_NOPHONE = "U0POCNONE1";
const DRILL_PHONE = "U0POCDRIL1";
const FROM = "U0POCFROM1";
const SHIFT = "shift_poc_test";
let n = 0;
let slack: FakeSlackClient;
let twilio: FakeTwilioClient;
const made: string[] = [];

async function incident(opts: { drill?: boolean; status?: string } = {}) {
  const id = `INC-POC${++n}${Math.floor(Math.random() * 1e6)}`;
  const ch = `C_POC_${id}`;
  await env.DB.prepare("INSERT INTO incidents (id, name, status, severity, routing_path, created_at, is_drill) VALUES (?, ?, ?, 'sev2', 'internal', ?, ?)")
    .bind(id, `${opts.drill ? "[DRILL] " : ""}Checkout errors`, opts.status ?? "investigating", new Date().toISOString(), opts.drill ? 1 : 0).run();
  await env.DB.prepare("INSERT INTO incident_channels (incident_id, channel, do_id) VALUES (?, ?, 'do_poc')").bind(id, ch).run();
  made.push(id);
  return { id, ch };
}
const timeline = async (id: string) =>
  ((await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? ORDER BY created_at").bind(id).all<{ body: string }>()).results ?? []).map((r) => r.body);

beforeEach(async () => {
  slack = new FakeSlackClient();
  twilio = new FakeTwilioClient();
  __setNotifierSlackClient(() => slack);
  __setNotifierTwilioClient(() => twilio);
  __setDashboardSlackClient(() => slack);
  __setControlsSlackClient(() => slack);
  (env as any).ONCALL_TWILIO_FROM = "+61400009999";
  delete (env as any).DRILLS_ONLY;
  await env.DB.prepare("INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, 'P', '+61400000081', 1, 0)").bind(ONCALL).run();
  await env.DB.prepare("INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, 'Q', '+61400000082', 0, 9)").bind(ESC_PHONE).run();
  await env.DB.prepare("INSERT OR IGNORE INTO drill_team_members (team_key, slack_user_id, phone, sort_order) VALUES ('support', ?, '+61400000083', 99)").bind(DRILL_PHONE).run();
  await env.DB.prepare("INSERT OR REPLACE INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES (?, ?, ?, ?, 1)")
    .bind(SHIFT, ONCALL, new Date(Date.now() - 3600_000).toISOString(), new Date(Date.now() + 3600_000).toISOString()).run();
});
afterEach(() => {
  __setNotifierSlackClient(undefined);
  __setNotifierTwilioClient(undefined);
  __setDashboardSlackClient(undefined);
  __setControlsSlackClient(undefined);
});
afterAll(async () => {
  for (const id of made) {
    await env.DB.prepare("DELETE FROM oncall_alert_messages WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE incident_id = ?)").bind(id).run();
    await env.DB.prepare("DELETE FROM oncall_escalations WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE incident_id = ?)").bind(id).run();
    await env.DB.prepare("DELETE FROM oncall_alerts WHERE incident_id = ?").bind(id).run();
    for (const t of ["incident_updates", "incident_channels"]) await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = ?").bind(SHIFT).run();
  await env.DB.prepare("DELETE FROM oncall_responders WHERE id IN (?, ?)").bind(ONCALL, ESC_PHONE).run();
  await env.DB.prepare("DELETE FROM drill_team_members WHERE slack_user_id = ?").bind(DRILL_PHONE).run();
});

describe("Page on-call (#641)", () => {
  it("pages Engineering on-call for a real incident, once at a time, and never sets a lead", async () => {
    const { id, ch } = await incident();
    const out = await pageOnCallForIncident(E, id, FROM);
    expect(out).toMatchObject({ result: "paged", target: ONCALL, drill: false });
    expect(onCallPageText(out)).toContain(`Paging Engineering on-call, <@${ONCALL}>`);
    // Slack in the incident channel, then a text, as the level 0 policy says.
    expect(slack.postedBlocks.some((p) => p.channel === ch && JSON.stringify(p.blocks).includes(`<@${ONCALL}>`))).toBe(true);
    expect(twilio.sms.some((s) => s.to === "+61400000081")).toBe(true);
    expect(await timeline(id)).toContain(`Engineering on-call (<@${ONCALL}>) paged by <@${FROM}>.`);
    const audit = await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'incident.page' AND target_id = ?").bind(id).first<{ actor: string }>();
    expect(audit!.actor).toBe(`slack:${FROM}`);
    // The paging state sees it, for the card, the web page and Claude.
    expect((await incidentPaging(E, id)).pages).toEqual([expect.objectContaining({ kind: "alert", open: true })]);

    // A second press while it's waiting shows the open page instead.
    const again = await pageOnCallForIncident(E, id, FROM);
    expect(again.result).toBe("already_paging");
    expect(onCallPageText(again)).toContain("already waiting for an answer");

    // Once acknowledged, a new page can go out; still no lead.
    await ackAlert(E, (out as { alertId: string }).alertId, ONCALL);
    expect((await pageOnCallForIncident(E, id, FROM)).result).toBe("paged");
    expect(await env.DB.prepare("SELECT 1 FROM incident_roles WHERE incident_id = ?").bind(id).first()).toBeNull();
  });

  it("refuses real pages in drills-only mode and for a resolved incident", async () => {
    const { id } = await incident();
    (env as any).DRILLS_ONLY = "true";
    expect(await pageOnCallForIncident(E, id, FROM)).toEqual({ result: "drills_only" });
    delete (env as any).DRILLS_ONLY;
    const done = await incident({ status: "resolved" });
    expect(await pageOnCallForIncident(E, done.id, FROM)).toEqual({ result: "resolved" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS c FROM oncall_alerts WHERE incident_id IN (?, ?)").bind(id, done.id).first<{ c: number }>())!.c).toBe(0);
  });

  it("a drill pages the drill on-call, never the real rotation", async () => {
    const { id } = await incident({ drill: true });
    (env as any).DRILLS_ONLY = "true";
    const out = await pageOnCallForIncident(E, id, FROM);
    delete (env as any).DRILLS_ONLY;
    expect(["paged", "no_one_on_call"]).toContain(out.result);
    expect((out as { drill?: boolean }).drill).toBe(true);
    const real = await env.DB.prepare("SELECT COUNT(*) AS c FROM oncall_alerts WHERE incident_id = ? AND is_drill = 0").bind(id).first<{ c: number }>();
    expect(real!.c).toBe(0);
  });

  it("the card has Page on-call beside Escalate, with a confirm", () => {
    const base = { incidentId: "INC-9", name: "x", severity: "sev2", routingPath: "internal", holders: {}, status: "investigating" } as const;
    const real = JSON.stringify(dashboardBlocks(base as never));
    expect(real).toContain(PAGE_ONCALL_ACTION);
    expect(real.indexOf("inc_ctl_escalate")).toBeLessThan(real.indexOf(PAGE_ONCALL_ACTION));
    expect(real).toContain("Page Engineering on-call?");
    expect(JSON.stringify(dashboardBlocks({ ...base, isDrill: true } as never))).toContain("Page the drill on-call?");
    expect(JSON.stringify(dashboardBlocks({ ...base, status: "resolved" } as never))).not.toContain(PAGE_ONCALL_ACTION);
  });
});

describe("Escalate can text and call (#641)", () => {
  const args = (incidentId: string, channelId: string, target: string, phone?: boolean) => ({ incidentId, channelId, from: FROM, target, reason: ".", via: "modal", phone });

  it("off by default: a Slack message only", async () => {
    const { id, ch } = await incident();
    await escalateToUser(E, slack, args(id, ch, ESC_PHONE));
    expect(twilio.sms).toHaveLength(0);
    expect(twilio.calls).toHaveLength(0);
    expect(slack.posted.find((p) => p.channel === ch)!.text).toBe(`<@${FROM}> escalated to <@${ESC_PHONE}> for more hands.`);
  });

  it("ticked: texts and calls the number on file, and says how they were reached", async () => {
    const { id, ch } = await incident();
    await escalateToUser(E, slack, args(id, ch, ESC_PHONE, true));
    expect(twilio.sms.map((s) => s.to)).toEqual(["+61400000082"]);
    expect(twilio.sms[0].body).toContain(`You're needed in ${id}`);
    expect(twilio.sms[0].body).not.toContain("DRILL");
    expect(twilio.calls.map((c) => c.to)).toEqual(["+61400000082"]);
    expect(slack.posted.find((p) => p.channel === ch)!.text).toContain(`escalated to <@${ESC_PHONE}> (Slack, text, call)`);
    expect(await timeline(id)).toContain(`<@${FROM}> escalated to <@${ESC_PHONE}> (Slack, text, call).`);
    const esc = (await incidentPaging(E, id)).escalations[0];
    expect(esc.deliveries).toEqual([{ channel: "slack", ok: true }, { channel: "sms", ok: true }, { channel: "voice", ok: true }]);
    expect(escalationLine(esc)).toContain("(Slack, text, call)");
  });

  it("a failed text stands out; a drill is marked as a drill in the text and the call", async () => {
    twilio.sendSms = async () => { throw new Error("twilio 400"); };
    const { id, ch } = await incident({ drill: true });
    await escalateToUser(E, slack, args(id, ch, DRILL_PHONE, true));
    expect(twilio.calls[0].twiml).toContain("This is a drill, not a real incident.");
    expect(slack.posted.find((p) => p.channel === ch)!.text).toContain("(Slack, *text failed*, call)");
    const esc = (await incidentPaging(E, id)).escalations[0];
    expect(escalationLine(esc)).toContain("*text failed*");
  });

  it("no number on file: says so, and the Slack message still goes", async () => {
    const { id, ch } = await incident();
    await escalateToUser(E, slack, args(id, ch, ESC_NOPHONE, true));
    expect(twilio.sms).toHaveLength(0);
    expect(slack.posted.some((p) => p.channel === ESC_NOPHONE)).toBe(true);
    expect(slack.posted.find((p) => p.channel === ch)!.text).toContain(`<@${ESC_NOPHONE}> has no phone number on file, so only the Slack message went.`);
    expect(escalationLine((await incidentPaging(E, id)).escalations[0])).toContain("Slack only: no phone number on file");
  });

  it("the form: tick box off by default, and a warning when the person picked has no number", async () => {
    const plain = JSON.stringify(escalateModalView("INC-1"));
    expect(plain).toContain("Also text and call them");
    expect(plain).not.toContain("initial_options");
    expect(JSON.stringify(escalateModalView("INC-1", { user: ESC_NOPHONE, hasPhone: false }))).toContain("has no phone number on file, so only the Slack message will go.");
    expect(JSON.stringify(escalateModalView("INC-1", { user: ESC_PHONE, hasPhone: true }))).toContain("has a phone number on file.");
  });

  it("submitting the form with the box ticked texts and calls", async () => {
    const { id } = await incident();
    await submitControlModal(E, {
      user: { id: FROM },
      view: {
        callback_id: ESCALATE_MODAL_CALLBACK,
        private_metadata: id,
        state: { values: { e_user_b: { e_user_a: { selected_user: ESC_PHONE } }, esc_phone_b: { esc_phone_a: { selected_options: [{ value: "phone" }] } } } },
      },
    } as never);
    expect(twilio.sms.map((s) => s.to)).toEqual(["+61400000082"]);
  });
});
