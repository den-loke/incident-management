import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestAlert } from "../src/oncall/alerts";
import { routeNewAlert } from "../src/oncall/routing";
import { CREATE_INCIDENT_ACTION_PREFIX, __setNotifierSlackClient } from "../src/oncall/notifier";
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
  await env.DB.prepare("UPDATE oncall_alerts SET incident_id = ? WHERE id = ?").bind(incidentId, out.alert.id).run();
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
  });
});
