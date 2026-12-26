import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseFeeds,
  pollPartner,
  pollPartnerStatus,
  __setPartnerFetch,
  type PartnerFeed,
} from "../src/oncall/partnerMonitor";
import { __setNotifierSlackClient } from "../src/oncall/notifier";
import { FakeSlackClient } from "../src/clients/fakeSlack";

const FEED: PartnerFeed = { id: "acme_pos", name: "Acme POS", url: "https://acme.example/api/v2/status.json" };
const KEY = "partner:acme_pos";
const FALLBACK = "C_partner_fallback";

function stubStatus(indicator: string, description = "") {
  __setPartnerFetch(async () =>
    new Response(JSON.stringify({ status: { indicator, description } }), {
      headers: { "content-type": "application/json" },
    }),
  );
}

async function openForKey(): Promise<number> {
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM oncall_alerts WHERE dedup_key = ? AND status IN ('firing','ack')",
  ).bind(KEY).first<{ n: number }>();
  return r?.n ?? 0;
}

const INC = "inc_partner_676";

async function clean() {
  await env.DB.prepare("DELETE FROM oncall_alerts WHERE dedup_key = ?").bind(KEY).run();
  await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(INC).run();
}

describe("partner monitor — config", () => {
  it("parseFeeds returns [] when unset or invalid, parses a valid array", () => {
    expect(parseFeeds({} as any)).toEqual([]);
    expect(parseFeeds({ PARTNER_STATUS_FEEDS: "not json" } as any)).toEqual([]);
    expect(parseFeeds({ PARTNER_STATUS_FEEDS: JSON.stringify([FEED]) } as any)).toEqual([FEED]);
  });

  it("pollPartnerStatus is a no-op when unconfigured", async () => {
    expect(await pollPartnerStatus({ ...(env as any), PARTNER_STATUS_FEEDS: undefined })).toEqual({ polled: 0 });
  });
});

describe("partner monitor — polling", () => {
  let fake: FakeSlackClient;
  beforeEach(async () => {
    await clean();
    (env as any).ONCALL_FALLBACK_CHANNEL = FALLBACK;
    fake = new FakeSlackClient(false);
    __setNotifierSlackClient(() => fake);
  });
  afterEach(async () => {
    __setPartnerFetch(undefined);
    __setNotifierSlackClient(undefined);
    delete (env as any).ONCALL_FALLBACK_CHANNEL;
    await clean();
  });

  it("opens an external alert when a partner is not operational (+ comms notice, no page)", async () => {
    stubStatus("major", "Partial outage");
    expect(await pollPartner(env as any, FEED)).toBe("firing");
    expect(await openForKey()).toBe(1);
    const row = await env.DB.prepare("SELECT route, severity FROM oncall_alerts WHERE dedup_key = ?")
      .bind(KEY).first<{ route: string; severity: string }>();
    expect(row?.route).toBe("external");
    expect(row?.severity).toBe("sev2"); // major → sev2
    // Comms notice posted to the fallback channel; NO escalation ladder.
    expect(fake.postedBlocks.some((b) => b.channel === FALLBACK && b.text.includes("Upstream alert"))).toBe(true);
    const esc = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM oncall_escalations e JOIN oncall_alerts a ON a.id=e.alert_id WHERE a.dedup_key = ?",
    ).bind(KEY).first<{ n: number }>();
    expect(esc?.n ?? 0).toBe(0);
  });

  it("dedups a still-firing partner (one open alert, notice only once)", async () => {
    stubStatus("major", "Partial outage");
    await pollPartner(env as any, FEED);
    const notices1 = fake.postedBlocks.filter((b) => b.channel === FALLBACK).length;
    await pollPartner(env as any, FEED); // still down
    expect(await openForKey()).toBe(1);
    expect(fake.postedBlocks.filter((b) => b.channel === FALLBACK).length).toBe(notices1); // no re-notify
  });

  // Each check is well past the 10-second duplicate window, like the real 5-minute poll (#676).
  async function age() {
    await env.DB.prepare(
      "UPDATE oncall_alerts SET received_at = '2026-01-01T00:00:00.000Z', last_fired_at = CASE WHEN last_fired_at IS NULL THEN NULL ELSE '2026-01-01T00:05:00.000Z' END WHERE dedup_key = ?",
    ).bind(KEY).run();
  }
  async function check(indicator: string, description = "") {
    await age();
    stubStatus(indicator, description);
    return pollPartner(env as any, FEED);
  }
  const CH = "C_PARTNER_676";
  async function promote(status = "investigating") {
    await env.DB.prepare("INSERT INTO incidents (id, name, status, severity, created_at) VALUES (?, 'p', ?, 'sev3', '2026-01-01T00:00:00.000Z')").bind(INC, status).run();
    await env.DB.prepare("INSERT INTO incident_channels (incident_id, channel, do_id) VALUES (?, ?, ?)").bind(INC, CH, INC).run();
    await env.DB.prepare("UPDATE oncall_alerts SET incident_id = ? WHERE dedup_key = ?").bind(INC, KEY).run();
  }
  const said = () => fake.posted.filter((p) => p.channel === CH).map((p) => p.text);
  const row = () =>
    env.DB.prepare("SELECT id, title, body, severity, status, refire_count FROM oncall_alerts WHERE dedup_key = ? ORDER BY rowid DESC LIMIT 1")
      .bind(KEY)
      .first<{ id: string; title: string; body: string; severity: string; status: string; refire_count: number }>();

  it("an unchanged status says nothing, with or without an incident (#676)", async () => {
    await check("minor", "Slow payments");
    await check("minor", "Slow payments");
    expect((await row())?.refire_count).toBe(0);
    await promote();
    await check("minor", "Slow payments");
    await check("minor", "Slow payments");
    expect(said()).toEqual([]);
    expect(fake.updated).toEqual([]);
    expect(await row()).toMatchObject({ refire_count: 0, severity: "sev3" });
  });

  it("a changed status is noted once in the incident and shown on the notice (#676)", async () => {
    await check("minor", "Slow payments");
    await promote();
    await check("critical", "Payments <!channel> down");
    await check("critical", "Payments <!channel> down");
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain('changed to "critical"');
    expect(said()[0]).toContain("was *Acme POS: Slow payments*");
    expect(said()[0]).not.toContain("<!channel>");
    expect(await row()).toMatchObject({ severity: "sev1", title: "Acme POS: Payments <!channel> down", refire_count: 0 });
    expect(fake.updated).toHaveLength(1);
    expect(JSON.stringify(fake.updated[0])).toContain('critical');
    const inc = await env.DB.prepare("SELECT severity FROM incidents WHERE id = ?").bind(INC).first<{ severity: string }>();
    expect(inc?.severity).toBe("sev3"); // stays with its lead
  });

  it("two checks arriving together with a new status post one line (#676)", async () => {
    await check("minor");
    await promote();
    await age();
    stubStatus("major");
    await Promise.all([pollPartner(env as any, FEED), pollPartner(env as any, FEED)]);
    expect(said()).toHaveLength(1);
  });

  it("down again after recovering, incident still open: one note, then quiet (#676)", async () => {
    await check("minor");
    await promote();
    const first = await row();
    expect(await check("none")).toBe("recovered");
    await check("major");
    await check("major");
    await check("major");
    expect(said().filter((t) => t.includes("fired again"))).toHaveLength(1);
    expect(await row()).toMatchObject({ id: first!.id, status: "firing", severity: "sev2", refire_count: 1 });
    expect(await check("none")).toBe("recovered");
    expect(said().filter((t) => t.includes("recovered"))).toHaveLength(2);
  });

  it("still down after its incident was resolved: a fresh alert and notice (#535)", async () => {
    await check("minor");
    await promote("resolved");
    const first = await row();
    await check("minor");
    expect((await row())?.id).not.toBe(first!.id);
    expect(await openForKey()).toBe(1);
    expect(fake.postedBlocks.filter((b) => b.channel === FALLBACK)).toHaveLength(2);
    expect(said()).toEqual([]);
  });

  it("auto-resolves when the partner recovers", async () => {
    stubStatus("critical", "Full outage");
    await pollPartner(env as any, FEED);
    expect(await openForKey()).toBe(1);
    stubStatus("none");
    expect(await pollPartner(env as any, FEED)).toBe("recovered");
    expect(await openForKey()).toBe(0);
  });

  it("operational with nothing open is a no-op", async () => {
    stubStatus("none");
    expect(await pollPartner(env as any, FEED)).toBe("ok");
    expect(await openForKey()).toBe(0);
  });

  it("a feed HTTP error is skipped (no alert, no throw)", async () => {
    __setPartnerFetch(async () => new Response("nope", { status: 500 }));
    expect(await pollPartner(env as any, FEED)).toBe("error");
    expect(await openForKey()).toBe(0);
  });
});
