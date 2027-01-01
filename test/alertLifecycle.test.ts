import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { alertDescription, ingestAlert } from "../src/oncall/alerts";
import { routeNewAlert } from "../src/oncall/routing";
import { ACK_ACTION_PREFIX, CREATE_INCIDENT_ACTION_PREFIX, __setNotifierSlackClient } from "../src/oncall/notifier";
import { ackAlert } from "../src/oncall/escalation";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { mapZendeskWebhook } from "../src/oncall/zendesk";

// Issues #152 (duplicate deliveries race), #166 (flaps after promotion) and
// #167 (recovered alerts keep their buttons). Rows are scoped by dedup_key /
// title prefix so they can be deleted from the shared test D1.
const FALLBACK = "C_lifecycle_fallback";
const SIGNING_SECRET = "e2e-signing-secret";
const encoder = new TextEncoder();

async function clean() {
  await env.DB.prepare(
    "DELETE FROM oncall_alert_messages WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE dedup_key LIKE 'test_lc_%' OR dedup_key LIKE 'zendesk:test_lc_%')",
  ).run();
  await env.DB.prepare(
    "DELETE FROM oncall_escalations WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE dedup_key LIKE 'test_lc_%' OR dedup_key LIKE 'zendesk:test_lc_%')",
  ).run();
  await env.DB.prepare("DELETE FROM oncall_alerts WHERE dedup_key LIKE 'test_lc_%' OR dedup_key LIKE 'zendesk:test_lc_%'").run();
  await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id LIKE 'inc_lc_%'").run();
  await env.DB.prepare("DELETE FROM incidents WHERE id LIKE 'inc_lc_%'").run();
}

async function openCount(key: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM oncall_alerts WHERE dedup_key = ? AND status IN ('firing','ack')",
  )
    .bind(key)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** An incident (with channel) that an alert with `key` was promoted to. */
async function seedPromoted(key: string, incidentId: string, channel: string, status = "investigating") {
  await env.DB.prepare("INSERT INTO incidents (id, name, status, created_at) VALUES (?, ?, ?, ?)")
    .bind(incidentId, "LC incident", status, new Date().toISOString())
    .run();
  await env.DB.prepare("INSERT INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)")
    .bind(channel, incidentId, incidentId)
    .run();
  const out = await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key });
  if (out.result !== "created") throw new Error("expected created");
  // Backdate the firing so a later delivery counts as a re-fire, not a
  // duplicate of this one (#187).
  await env.DB.prepare("UPDATE oncall_alerts SET incident_id = ?, received_at = ? WHERE id = ?")
    .bind(incidentId, new Date(Date.now() - 60_000).toISOString(), out.alert.id)
    .run();
  return out.alert;
}

async function sign(rawBody: string, timestamp: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${rawBody}`));
  return `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

describe("alert lifecycle", () => {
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

  describe("duplicate deliveries at once (#152)", () => {
    it("opens one alert when the same alert arrives in parallel", async () => {
      const key = "test_lc_race";
      const outs = await Promise.all(
        Array.from({ length: 5 }, () => ingestAlert(env as any, { title: "LC_race", dedup_key: key, route: "external" })),
      );
      expect(outs.filter((o) => o.result === "created")).toHaveLength(1);
      expect(outs.filter((o) => o.result === "deduped")).toHaveLength(4);
      expect(await openCount(key)).toBe(1);
      const ids = new Set(outs.map((o) => ("alert" in o ? o.alert.id : null)));
      expect(ids.size).toBe(1);
    });

    it("opens one alert when the same Zendesk ticket arrives three times at once", async () => {
      const mapped = mapZendeskWebhook({ ticket: { id: "test_lc_zd", subject: "LC_zd", status: "open" } } as any);
      if (!mapped) throw new Error("unmappable");
      const outs = await Promise.all([1, 2, 3].map(() => ingestAlert(env as any, mapped.input)));
      expect(outs.filter((o) => o.result === "created")).toHaveLength(1);
      expect(await openCount(mapped.input.dedup_key!)).toBe(1);
    });

    it("still creates separate alerts for firings with no dedup_key", async () => {
      const outs = await Promise.all([1, 2].map(() => ingestAlert(env as any, { title: "LC_nokey" })));
      expect(outs.every((o) => o.result === "created")).toBe(true);
      await env.DB.prepare("DELETE FROM oncall_alerts WHERE title = 'LC_nokey'").run();
    });
  });

  describe("flaps after promotion (#166)", () => {
    it("links a re-fire to the open incident instead of opening and paging a new alert", async () => {
      const key = "test_lc_refire";
      await seedPromoted(key, "inc_lc_refire", "C_LC_REFIRE");
      await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key, status: "resolved" });

      const out = await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key });
      expect(out).toEqual({ result: "linked", incident_id: "inc_lc_refire" });
      expect(await openCount(key)).toBe(0);
      expect(fake.posted.some((p) => p.channel === "C_LC_REFIRE" && p.text.includes("fired again"))).toBe(true);
      expect(fake.posted.some((p) => p.channel === FALLBACK)).toBe(false);
    });

    it("opens a fresh alert once the promoted incident is resolved", async () => {
      const key = "test_lc_refire_closed";
      await seedPromoted(key, "inc_lc_closed", "C_LC_CLOSED", "resolved");
      await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key, status: "resolved" });
      const out = await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key });
      expect(out.result).toBe("created");
    });

    it("posts a one-line recovery note in the open incident's channel", async () => {
      const key = "test_lc_recover";
      await seedPromoted(key, "inc_lc_recover", "C_LC_RECOVER");
      const rec = await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key, status: "resolved" });
      expect(rec).toEqual({ result: "resolved", count: 1 });
      const notes = fake.posted.filter((p) => p.channel === "C_LC_RECOVER" && p.text.includes("recovered"));
      expect(notes).toHaveLength(1);
    });

    it("announces a recovery once when two recoveries arrive together", async () => {
      const key = "test_lc_recover2";
      await seedPromoted(key, "inc_lc_recover2", "C_LC_RECOVER2");
      const outs = await Promise.all([1, 2].map(() =>
        ingestAlert(env as any, { title: "LC_promoted", dedup_key: key, status: "resolved" }),
      ));
      expect(outs.filter((o) => o.result === "resolved")).toHaveLength(1);
      expect(fake.posted.filter((p) => p.channel === "C_LC_RECOVER2")).toHaveLength(1);
    });
  });

  describe("recovered alerts (#167)", () => {
    it("rewrites the page to Recovered and removes its buttons", async () => {
      const key = "test_lc_page";
      const out = await ingestAlert(env as any, { title: "LC_page", dedup_key: key });
      if (out.result !== "created") throw new Error("expected created");
      await routeNewAlert(env as any, out.alert); // internal → pages in the fallback channel
      const page = fake.postedBlocks.find((b) => b.channel === FALLBACK);
      expect(page).toBeTruthy();

      await ingestAlert(env as any, { title: "LC_page", dedup_key: key, status: "resolved" });
      const upd = fake.updated.find((u) => u.channel === FALLBACK && u.ts === page!.ts);
      expect(upd).toBeTruthy();
      expect(upd!.text).toContain("Recovered");
      expect(JSON.stringify(upd!.blocks)).not.toContain(CREATE_INCIDENT_ACTION_PREFIX);
    });

    it("rewrites an external-route notice too", async () => {
      const key = "test_lc_notice";
      const out = await ingestAlert(env as any, { title: "LC_notice", dedup_key: key, route: "external" });
      if (out.result !== "created") throw new Error("expected created");
      await routeNewAlert(env as any, out.alert);
      await ingestAlert(env as any, { title: "LC_notice", dedup_key: key, status: "resolved" });
      expect(fake.updated.filter((u) => u.channel === FALLBACK)).toHaveLength(1);
    });

    it("refuses a late Create incident click with an ephemeral hint", async () => {
      const key = "test_lc_late";
      const out = await ingestAlert(env as any, { title: "LC_late", dedup_key: key, route: "external" });
      if (out.result !== "created") throw new Error("expected created");
      await ingestAlert(env as any, { title: "LC_late", dedup_key: key, status: "resolved" });

      const payload = {
        type: "block_actions",
        user: { id: "U_LATE" },
        channel: { id: FALLBACK },
        actions: [{ action_id: `${CREATE_INCIDENT_ACTION_PREFIX}${out.alert.id}`, value: out.alert.id }],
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

      expect(fake.ephemeral.some((e) => e.user === "U_LATE" && e.text.includes("already recovered"))).toBe(true);
      const alert = await env.DB.prepare("SELECT incident_id FROM oncall_alerts WHERE id = ?")
        .bind(out.alert.id)
        .first<{ incident_id: string | null }>();
      expect(alert?.incident_id).toBeNull();
    });

    it("refuses a late Ack click and does not audit it as an ack (#533)", async () => {
      const key = "test_lc_late_ack";
      const out = await ingestAlert(env as any, { title: "LC_late_ack", dedup_key: key, route: "external" });
      if (out.result !== "created") throw new Error("expected created");
      await ingestAlert(env as any, { title: "LC_late_ack", dedup_key: key, status: "resolved" });
      expect(await ackAlert(env as any, out.alert.id, "U_LATE_ACK")).toEqual({ result: "ignored", reason: "alert_recovered" });

      const payload = {
        type: "block_actions",
        user: { id: "U_LATE_ACK" },
        channel: { id: FALLBACK },
        actions: [{ action_id: `${ACK_ACTION_PREFIX}${out.alert.id}`, value: out.alert.id }],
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

      const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'alert.ack' AND target_id = ?")
        .bind(out.alert.id)
        .first<{ n: number }>();
      expect(audit?.n).toBe(0);
      const alert = await env.DB.prepare("SELECT status FROM oncall_alerts WHERE id = ?")
        .bind(out.alert.id)
        .first<{ status: string }>();
      expect(alert?.status).toBe("resolved");
    });
  });
  describe("re-fire while the promoted alert is still open (#183)", () => {
    it("notes the re-fire in the incident channel with the new title", async () => {
      const key = "test_lc_open_refire";
      await seedPromoted(key, "inc_lc_open_refire", "C_LC_OPEN_REFIRE");
      // No recovery in between: the promoted alert is still open.
      const out = await ingestAlert(env as any, { title: "LC_promoted 14x baseline", dedup_key: key });
      expect(out).toEqual({ result: "linked", incident_id: "inc_lc_open_refire" });
      expect(await openCount(key)).toBe(1);
      const notes = fake.posted.filter((p) => p.channel === "C_LC_OPEN_REFIRE" && p.text.includes("fired again"));
      expect(notes).toHaveLength(1);
      expect(notes[0].text).toContain("14x baseline");
      expect(fake.posted.some((p) => p.channel === FALLBACK)).toBe(false);
    });

    it("opens a fresh alert when the incident it was promoted to is already resolved (#535)", async () => {
      const key = "test_lc_open_refire_closed";
      const old = await seedPromoted(key, "inc_lc_open_closed", "C_LC_OPEN_CLOSED", "resolved");
      const out = await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key });
      expect(out.result).toBe("created");
      if (out.result === "created") expect(out.alert.id).not.toBe(old.id);
      expect(fake.posted.some((p) => p.channel === "C_LC_OPEN_CLOSED")).toBe(false);
    });
  });

  describe("duplicate deliveries vs re-fires (#187)", () => {
    it("copies sent together leave the body alone and say nothing in the incident", async () => {
      const key = "test_lc_dup_copies";
      const alert = await seedPromoted(key, "inc_lc_dup_copies", "C_LC_DUP_COPIES");
      // The seed is backdated; make it look just-fired so the copies are duplicates.
      await env.DB.prepare("UPDATE oncall_alerts SET received_at = ? WHERE id = ?").bind(new Date().toISOString(), alert.id).run();
      const outs = await Promise.all([1, 2].map(() => ingestAlert(env as any, { title: "LC_promoted", dedup_key: key })));
      expect(outs.every((o) => o.result === "deduped")).toBe(true);
      const row = await env.DB.prepare("SELECT body, refire_count FROM oncall_alerts WHERE id = ?")
        .bind(alert.id)
        .first<{ body: string | null; refire_count: number }>();
      expect(row?.body ?? "").not.toContain("re-fired");
      expect(row?.refire_count).toBe(0);
      expect(fake.posted.some((p) => p.channel === "C_LC_DUP_COPIES")).toBe(false);
    });

    it("a re-fire at a higher severity raises the alert and the note says so (#780)", async () => {
      const key = "test_lc_worse";
      const alert = await seedPromoted(key, "inc_lc_worse", "C_LC_WORSE");
      await env.DB.prepare("UPDATE oncall_alerts SET severity = 'sev3' WHERE id = ?").bind(alert.id).run();
      await ingestAlert(env as any, { title: "LC_worse_new", body: "everywhere", severity: "sev1", dedup_key: key });
      const row = await env.DB.prepare("SELECT title, body, severity FROM oncall_alerts WHERE id = ?")
        .bind(alert.id)
        .first<{ title: string; body: string | null; severity: string }>();
      expect(row).toEqual({ title: "LC_worse_new", body: "everywhere", severity: "sev1" });
      const note = fake.posted.find((p) => p.channel === "C_LC_WORSE" && p.text.includes("fired again"));
      expect(note?.text).toContain("now SEV1");
      const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = 'inc_lc_worse'").first<{ status: string }>();
      expect(inc?.status).toBe("investigating");
    });

    it("a re-fire at a lower or missing severity leaves the alert alone (#780)", async () => {
      const key = "test_lc_lower";
      const alert = await seedPromoted(key, "inc_lc_lower", "C_LC_LOWER");
      await env.DB.prepare("UPDATE oncall_alerts SET severity = 'sev2' WHERE id = ?").bind(alert.id).run();
      await ingestAlert(env as any, { title: "LC_lower_new", severity: "sev4", dedup_key: key });
      const row = await env.DB.prepare("SELECT title, severity, refire_count FROM oncall_alerts WHERE id = ?")
        .bind(alert.id)
        .first<{ title: string; severity: string; refire_count: number }>();
      expect(row).toEqual({ title: "LC_promoted", severity: "sev2", refire_count: 1 });
      expect(fake.posted.find((p) => p.channel === "C_LC_LOWER" && p.text.includes("fired again"))?.text).not.toContain("now SEV");
    });

    it("a later re-fire is counted, not appended to the body", async () => {
      const key = "test_lc_dup_counted";
      const alert = await seedPromoted(key, "inc_lc_dup_counted", "C_LC_DUP_COUNTED");
      await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key });
      // A second copy right after the re-fire is a duplicate of it.
      await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key });
      const row = await env.DB.prepare("SELECT body, refire_count, last_fired_at FROM oncall_alerts WHERE id = ?")
        .bind(alert.id)
        .first<{ body: string | null; refire_count: number; last_fired_at: string | null }>();
      expect(row?.body ?? "").not.toContain("re-fired");
      expect(row?.refire_count).toBe(1);
      expect(row?.last_fired_at).toBeTruthy();
      expect(fake.posted.filter((p) => p.channel === "C_LC_DUP_COUNTED" && p.text.includes("fired again"))).toHaveLength(1);
    });

    it("strips legacy re-fire lines from an alert's description", () => {
      expect(alertDescription("Checkout 5xx\n↻ re-fired at 2026-12-03T14:26:25.718Z")).toBe("Checkout 5xx");
      expect(alertDescription("↻ re-fired at 2026-12-03T14:26:25.718Z ")).toBeUndefined();
      expect(alertDescription(null)).toBeUndefined();
    });
  });

  describe("recovery after promotion (#184)", () => {
    it("links the incident instead of prompting a new declare", async () => {
      const key = "test_lc_rec_link";
      const alert = await seedPromoted(key, "inc_lc_rec_link", "C_LC_REC_LINK");
      await env.DB.prepare("INSERT INTO oncall_alert_messages (alert_id, channel, ts) VALUES (?, ?, ?)")
        .bind(alert.id, FALLBACK, "111.222")
        .run();
      await ingestAlert(env as any, { title: "LC_promoted", dedup_key: key, status: "resolved" });
      const upd = fake.updated.find((u) => u.ts === "111.222");
      const body = JSON.stringify(upd!.blocks);
      expect(body).toContain("<#C_LC_REC_LINK>");
      expect(body).toContain("inc_lc_rec_link");
      expect(body).not.toContain("Declare an incident");
    });
  });

  describe("ack shows on the page (#185)", () => {
    async function pagedAlert(key: string) {
      const out = await ingestAlert(env as any, { title: "LC_ack", dedup_key: key, severity: "sev3" });
      if (out.result !== "created") throw new Error("expected created");
      await routeNewAlert(env as any, out.alert);
      const page = fake.postedBlocks.find((b) => b.channel === FALLBACK);
      expect(page).toBeTruthy();
      return { alert: out.alert, page: page! };
    }

    it("rewrites the page with who acked and drops the Ack button", async () => {
      const { alert, page } = await pagedAlert("test_lc_ack");
      const out = await ackAlert(env as any, alert.id, "UACKER1");
      expect(out.result).toBe("acked");
      const upd = fake.updated.find((u) => u.channel === FALLBACK && u.ts === page.ts);
      expect(upd).toBeTruthy();
      const body = JSON.stringify(upd!.blocks);
      expect(body).toContain("Acked by <@UACKER1>");
      expect(body).not.toContain(ACK_ACTION_PREFIX);
      expect(body).toContain(CREATE_INCIDENT_ACTION_PREFIX);
    });

    it("names the web user for a web ack", async () => {
      const { alert, page } = await pagedAlert("test_lc_ack_web");
      await ackAlert(env as any, alert.id, "web:UWEBBY1");
      const upd = fake.updated.find((u) => u.ts === page.ts);
      expect(JSON.stringify(upd!.blocks)).toContain("<@UWEBBY1>");
    });

    it("does not rewrite again on a second ack", async () => {
      const { alert } = await pagedAlert("test_lc_ack_twice");
      await ackAlert(env as any, alert.id, "U_ONE");
      const n = fake.updated.length;
      const again = await ackAlert(env as any, alert.id, "U_TWO");
      expect(again.result).toBe("ignored");
      expect(fake.updated.length).toBe(n);
    });
  });
});
