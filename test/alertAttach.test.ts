import { env, SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestAlert, getAlert, listOpenAlerts } from "../src/oncall/alerts";
import { routeNewAlert } from "../src/oncall/routing";
import {
  ACK_ACTION_PREFIX,
  ATTACH_ACTION_PREFIX,
  ATTACH_TO_ACTION_PREFIX,
  CREATE_INCIDENT_ACTION_PREFIX,
  __setNotifierSlackClient,
} from "../src/oncall/notifier";
import { ackAlert } from "../src/oncall/escalation";
import { attachAlertToIncident, listAttachTargets } from "../src/oncall/attach";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { FakeSlackClient } from "../src/clients/fakeSlack";

// Issue #227: attach an on-call alert to an incident that is already open.
// Rows are scoped by dedup_key / incident id prefix so they can be deleted
// from the shared test D1.
const FALLBACK = "C_attach_fallback";
const SIGNING_SECRET = "e2e-signing-secret";
const encoder = new TextEncoder();

async function clean() {
  const mine = "SELECT id FROM oncall_alerts WHERE dedup_key LIKE 'test_att_%'";
  await env.DB.prepare(`DELETE FROM audit_log WHERE target_id IN (${mine})`).run();
  await env.DB.prepare(`DELETE FROM oncall_alert_messages WHERE alert_id IN (${mine})`).run();
  await env.DB.prepare(`DELETE FROM oncall_escalations WHERE alert_id IN (${mine})`).run();
  await env.DB.prepare("DELETE FROM oncall_alerts WHERE dedup_key LIKE 'test_att_%'").run();
  await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id LIKE 'inc_att_%'").run();
  await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id LIKE 'inc_att_%'").run();
  await env.DB.prepare("DELETE FROM incidents WHERE id LIKE 'inc_att_%'").run();
}

async function seedIncident(id: string, channel: string, status = "investigating") {
  await env.DB.prepare("INSERT INTO incidents (id, name, status, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, `Attach incident ${id}`, status, new Date().toISOString())
    .run();
  await env.DB.prepare("INSERT INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)")
    .bind(channel, id, id)
    .run();
}

/** A new internal alert, paged in the fallback channel. */
async function seedAlert(key: string, title = "ATT ledger lag") {
  const out = await ingestAlert(env as any, { title, dedup_key: key, severity: "sev2" });
  if (out.result !== "created") throw new Error("expected created");
  await routeNewAlert(env as any, out.alert);
  // Backdate so a later delivery is a re-fire, not a duplicate of this one (#187).
  await env.DB.prepare("UPDATE oncall_alerts SET received_at = ? WHERE id = ?")
    .bind(new Date(Date.now() - 60_000).toISOString(), out.alert.id)
    .run();
  return out.alert;
}

async function sign(rawBody: string, timestamp: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${rawBody}`));
  return `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function click(actionId: string, value: string, user = "U0ATTACH01") {
  const payload = {
    type: "block_actions",
    user: { id: user },
    channel: { id: FALLBACK },
    actions: [{ action_id: actionId, value }],
  };
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const req = new Request("https://example.com/slack/interactivity", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "X-Slack-Request-Timestamp": ts,
      "X-Slack-Signature": await sign(raw, ts),
    },
    body: raw,
  });
  const ctx = createExecutionContext();
  const res = await handleSlackInteractivity(req, env as any, ctx);
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
}

describe("attach an alert to an open incident (#227)", () => {
  let fake: FakeSlackClient;

  beforeEach(async () => {
    await clean();
    (env as any).ONCALL_FALLBACK_CHANNEL = FALLBACK;
    fake = new FakeSlackClient(false);
    __setNotifierSlackClient(() => fake);
  });

  afterEach(async () => {
    __setNotifierSlackClient(undefined);
    delete (env as any).ONCALL_FALLBACK_CHANNEL;
    await clean();
  });

  it("puts an Add to open incident button on the page", async () => {
    const alert = await seedAlert("test_att_button");
    const page = fake.postedBlocks.find((b) => b.channel === FALLBACK);
    expect(JSON.stringify(page!.blocks)).toContain(`${ATTACH_ACTION_PREFIX}${alert.id}`);
  });

  it("links the alert, stops the ladder and tells the incident", async () => {
    await seedIncident("inc_att_1", "C_ATT_1");
    const alert = await seedAlert("test_att_link");

    const out = await attachAlertToIncident(env as any, alert.id, "inc_att_1", "U0ATTACH01");
    expect(out).toEqual({ result: "attached", incidentId: "inc_att_1", channel: "C_ATT_1" });

    const row = await getAlert(env as any, alert.id);
    expect(row!.incident_id).toBe("inc_att_1");
    expect(row!.attached_by).toBe("U0ATTACH01");
    expect(row!.status).toBe("ack");

    // The page: no buttons left, and it says where the alert went.
    const upd = fake.updated.filter((u) => u.channel === FALLBACK).pop();
    const body = JSON.stringify(upd!.blocks);
    expect(body).toContain("Added to");
    expect(body).not.toContain(ACK_ACTION_PREFIX);
    expect(body).not.toContain(CREATE_INCIDENT_ACTION_PREFIX);
    expect(body).not.toContain(ATTACH_ACTION_PREFIX);

    // The incident channel and timeline.
    const note = fake.posted.find((p) => p.channel === "C_ATT_1");
    expect(note!.text).toContain("<@U0ATTACH01> added an alert to this incident");
    const tl = await env.DB.prepare("SELECT body, status FROM incident_updates WHERE incident_id = 'inc_att_1'").all<{ body: string; status: string }>();
    expect(tl.results).toHaveLength(1);
    expect(tl.results[0].body).toContain("ATT ledger lag (SEV2)");
    expect(tl.results[0].status).toBe("investigating");
  });

  it("notes a re-fire and the recovery in the incident, and the page says Handled in", async () => {
    await seedIncident("inc_att_2", "C_ATT_2");
    const alert = await seedAlert("test_att_follow");
    await attachAlertToIncident(env as any, alert.id, "inc_att_2", "U0ATTACH01");
    const pagesBefore = fake.postedBlocks.filter((b) => b.channel === FALLBACK).length;

    const refire = await ingestAlert(env as any, { title: "ATT ledger lag", dedup_key: "test_att_follow" });
    expect(refire).toEqual({ result: "linked", incident_id: "inc_att_2" });
    expect(fake.posted.some((p) => p.channel === "C_ATT_2" && p.text.includes("An alert attached to this incident fired again"))).toBe(true);
    expect(fake.postedBlocks.filter((b) => b.channel === FALLBACK)).toHaveLength(pagesBefore);

    await ingestAlert(env as any, { title: "ATT ledger lag", dedup_key: "test_att_follow", status: "resolved" });
    expect(fake.posted.some((p) => p.channel === "C_ATT_2" && p.text.includes("An alert attached to this incident recovered"))).toBe(true);
    const upd = fake.updated.filter((u) => u.channel === FALLBACK).pop();
    expect(JSON.stringify(upd!.blocks)).toContain("Handled in");

    // Firing again after recovery while the incident is open: noted there, no new alert.
    const again = await ingestAlert(env as any, { title: "ATT ledger lag", dedup_key: "test_att_follow" });
    expect(again).toEqual({ result: "linked", incident_id: "inc_att_2" });
  });

  it("notes each attached alert's recovery when two share an incident", async () => {
    await seedIncident("inc_att_3", "C_ATT_3");
    const a = await seedAlert("test_att_two_a", "ATT region AU");
    const b = await seedAlert("test_att_two_b", "ATT region US");
    await attachAlertToIncident(env as any, a.id, "inc_att_3", "U0ATTACH01");
    await attachAlertToIncident(env as any, b.id, "inc_att_3", "U0ATTACH01");
    await ingestAlert(env as any, { title: "ATT region AU", dedup_key: "test_att_two_a", status: "resolved" });
    await ingestAlert(env as any, { title: "ATT region US", dedup_key: "test_att_two_b", status: "resolved" });
    const notes = fake.posted.filter((p) => p.channel === "C_ATT_3" && p.text.includes("recovered"));
    expect(notes.map((n) => n.text).join("\n")).toContain("ATT region AU");
    expect(notes.map((n) => n.text).join("\n")).toContain("ATT region US");
  });

  it("refuses a resolved incident, a recovered alert and a second link", async () => {
    await seedIncident("inc_att_closed", "C_ATT_CLOSED", "resolved");
    await seedIncident("inc_att_open", "C_ATT_OPEN");
    await seedIncident("inc_att_other", "C_ATT_OTHER");
    const alert = await seedAlert("test_att_refuse");

    expect(await attachAlertToIncident(env as any, alert.id, "inc_att_closed", "U0ATTACH01")).toEqual({ result: "refused", reason: "incident_resolved" });
    expect(await attachAlertToIncident(env as any, alert.id, "inc_att_missing", "U0ATTACH01")).toEqual({ result: "refused", reason: "incident_not_found" });
    expect(await attachAlertToIncident(env as any, "alert_att_missing", "inc_att_open", "U0ATTACH01")).toEqual({ result: "refused", reason: "alert_not_found" });

    // Two people pick different incidents at once: exactly one link.
    const outs = await Promise.all([
      attachAlertToIncident(env as any, alert.id, "inc_att_open", "U0ATTACH01"),
      attachAlertToIncident(env as any, alert.id, "inc_att_other", "U0ATTACH02"),
    ]);
    expect(outs.filter((o) => o.result === "attached")).toHaveLength(1);
    const loser = outs.find((o) => o.result === "refused");
    expect(loser).toMatchObject({ reason: "already_linked" });

    const gone = await seedAlert("test_att_recovered", "ATT gone");
    await ingestAlert(env as any, { title: "ATT gone", dedup_key: "test_att_recovered", status: "resolved" });
    expect(await attachAlertToIncident(env as any, gone.id, "inc_att_open", "U0ATTACH01")).toEqual({ result: "refused", reason: "alert_recovered" });
  });

  it("does not overtake a Create incident click in flight", async () => {
    await seedIncident("inc_att_claim", "C_ATT_CLAIM");
    const alert = await seedAlert("test_att_claim");
    await env.DB.prepare("UPDATE oncall_alerts SET promote_claimed_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), alert.id)
      .run();
    expect(await attachAlertToIncident(env as any, alert.id, "inc_att_claim", "U0ATTACH01")).toEqual({ result: "refused", reason: "promotion_in_progress" });
  });

  it("Slack: the button lists open incidents, and a pick links and audits", async () => {
    await seedIncident("inc_att_slack", "C_ATT_SLACK");
    await seedIncident("inc_att_slack_closed", "C_ATT_SLACK_CLOSED", "resolved");
    const alert = await seedAlert("test_att_slack");

    await click(`${ATTACH_ACTION_PREFIX}${alert.id}`, alert.id);
    const picker = fake.ephemeral.find((e) => e.channel === FALLBACK && e.blocks);
    expect(picker).toBeTruthy();
    const body = JSON.stringify(picker!.blocks);
    expect(body).toContain(`${ATTACH_TO_ACTION_PREFIX}${alert.id}:inc_att_slack`);
    expect(body).not.toContain("inc_att_slack_closed");
    expect((await getAlert(env as any, alert.id))!.incident_id).toBeNull();

    await click(`${ATTACH_TO_ACTION_PREFIX}${alert.id}:inc_att_slack`, "inc_att_slack");
    expect((await getAlert(env as any, alert.id))!.incident_id).toBe("inc_att_slack");
    const audit = await env.DB.prepare("SELECT actor, detail FROM audit_log WHERE action = 'alert.attach' AND target_id = ?")
      .bind(alert.id)
      .first<{ actor: string; detail: string }>();
    expect(audit!.actor).toBe("slack:U0ATTACH01");
    expect(audit!.detail).toContain("inc_att_slack");

    // A second click on the stale button explains instead of opening a picker.
    const before = fake.ephemeral.length;
    await click(`${ATTACH_ACTION_PREFIX}${alert.id}`, alert.id);
    expect(fake.ephemeral.length).toBe(before + 1);
    expect(fake.ephemeral[before].text).toContain("already being handled in inc_att_slack");
  });

  it("lists only open incidents as targets", async () => {
    await seedIncident("inc_att_t_open", "C_ATT_T_OPEN");
    await seedIncident("inc_att_t_closed", "C_ATT_T_CLOSED", "resolved");
    const { incidents } = await listAttachTargets(env as any);
    const ids = incidents.map((i) => i.id);
    expect(ids).toContain("inc_att_t_open");
    expect(ids).not.toContain("inc_att_t_closed");
  });

  it("an acked alert that recovers unlinked says who acked it, not Declare", async () => {
    const alert = await seedAlert("test_att_ackrec", "ATT acked");
    await ackAlert(env as any, alert.id, "U0ATTACH01");
    await ingestAlert(env as any, { title: "ATT acked", dedup_key: "test_att_ackrec", status: "resolved" });
    const upd = fake.updated.filter((u) => u.channel === FALLBACK).pop();
    const body = JSON.stringify(upd!.blocks);
    expect(body).toContain("Acked by <@U0ATTACH01>");
    expect(body).not.toContain("Declare an incident");
  });

  it("an unacked alert that recovers unlinked still says Declare", async () => {
    await seedAlert("test_att_norec", "ATT quiet");
    await ingestAlert(env as any, { title: "ATT quiet", dedup_key: "test_att_norec", status: "resolved" });
    const upd = fake.updated.filter((u) => u.channel === FALLBACK).pop();
    expect(JSON.stringify(upd!.blocks)).toContain("Declare an incident");
  });
  it("web: POST attach needs a session, links, audits, and reports refusals", async () => {
    await seedIncident("inc_att_web", "C_ATT_WEB");
    const alert = await seedAlert("test_att_web");
    const post = (path: string, c: string | null, body: unknown) =>
      SELF.fetch(`https://example.com${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(c ? { Cookie: c } : {}) },
        body: JSON.stringify(body),
      });
    const c = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U0ATTWEB01", team_id: "T_E2E", name: "Web" }), SIGNING_SECRET)}`;
    const path = `/api/oncall/alerts/${alert.id}/attach`;

    expect((await post(path, null, { incident_id: "inc_att_web" })).status).toBe(401);
    expect((await getAlert(env as any, alert.id))!.incident_id).toBeNull();
    expect((await post(path, c, {})).status).toBe(400);
    expect((await post(path, c, { incident_id: "inc_att_nope" })).status).toBe(404);

    const ok = await post(path, c, { incident_id: "inc_att_web" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ incidentId: "inc_att_web" });
    expect((await getAlert(env as any, alert.id))!.attached_by).toBe("web:U0ATTWEB01");
    const audit = await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'alert.attach' AND target_id = ?")
      .bind(alert.id)
      .first<{ actor: string }>();
    expect(audit!.actor).toBe("web:U0ATTWEB01");

    const again = await post(path, c, { incident_id: "inc_att_web" });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe("already_linked");
  });

  describe("an alert whose incident is resolved is handled by nobody (#535)", () => {
    async function stranded(key: string, inc: string) {
      await seedIncident(inc, `C_${inc}`);
      const alert = await seedAlert(key);
      await attachAlertToIncident(env as any, alert.id, inc, "U0ATTACH01");
      await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(inc).run();
      // Last firing well in the past, so the next delivery is a genuine re-fire.
      await env.DB.prepare("UPDATE oncall_alerts SET last_fired_at = ? WHERE id = ?")
        .bind(new Date(Date.now() - 60_000).toISOString(), alert.id)
        .run();
      return alert;
    }

    it("a re-fire closes the stranded alert and opens a fresh one that can page", async () => {
      const alert = await stranded("test_att_str_refire", "inc_att_str_1");
      const out = await ingestAlert(env as any, { title: "ATT ledger lag", dedup_key: "test_att_str_refire" });
      expect(out.result).toBe("created");
      if (out.result !== "created") return;
      expect(out.alert.id).not.toBe(alert.id);
      expect(out.alert.incident_id).toBeNull();
      expect(out.alert.status).toBe("firing");
      const old = await getAlert(env as any, alert.id);
      expect(old!.status).toBe("resolved");
      expect(old!.incident_id).toBe("inc_att_str_1"); // kept as history
      const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE target_id = ? AND action = 'alert.refire_after_resolve'")
        .bind(alert.id)
        .first();
      expect(audit).not.toBeNull();
    });

    it("a duplicate delivery right after a firing still folds", async () => {
      const alert = await stranded("test_att_str_dup", "inc_att_str_2");
      await env.DB.prepare("UPDATE oncall_alerts SET last_fired_at = ? WHERE id = ?").bind(new Date().toISOString(), alert.id).run();
      const out = await ingestAlert(env as any, { title: "ATT ledger lag", dedup_key: "test_att_str_dup" });
      expect(out.result).toBe("deduped");
      expect((await getAlert(env as any, alert.id))!.status).toBe("ack");
    });

    it("can be added to another open incident", async () => {
      const alert = await stranded("test_att_str_move", "inc_att_str_3");
      await seedIncident("inc_att_str_4", "C_inc_att_str_4");
      const out = await attachAlertToIncident(env as any, alert.id, "inc_att_str_4", "U0ATTACH02");
      expect(out).toEqual({ result: "attached", incidentId: "inc_att_str_4", channel: "C_inc_att_str_4" });
      const row = await getAlert(env as any, alert.id);
      expect(row!.incident_id).toBe("inc_att_str_4");
      expect(row!.attached_by).toBe("U0ATTACH02");
    });

    it("the web list shows it unlinked, so Create incident is offered again", async () => {
      const alert = await stranded("test_att_str_list", "inc_att_str_5");
      const row = (await listOpenAlerts(env as any)).find((a) => a.id === alert.id);
      expect(row!.incident_id).toBeNull();
      expect("linked_open" in row!).toBe(false);
    });

    it("an alert linked to an open incident still refuses a second link", async () => {
      await seedIncident("inc_att_str_6", "C_inc_att_str_6");
      await seedIncident("inc_att_str_7", "C_inc_att_str_7");
      const alert = await seedAlert("test_att_str_open");
      await attachAlertToIncident(env as any, alert.id, "inc_att_str_6", "U0ATTACH01");
      const out = await attachAlertToIncident(env as any, alert.id, "inc_att_str_7", "U0ATTACH01");
      expect(out).toEqual({ result: "refused", reason: "already_linked", incidentId: "inc_att_str_6" });
      expect((await listOpenAlerts(env as any)).find((a) => a.id === alert.id)!.incident_id).toBe("inc_att_str_6");
    });
  });
});
