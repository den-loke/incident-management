// Statuspage mirror behind the 👍 gate (#94). Everything runs against a fake
// Statuspage API (an in-memory fetch), never the real service.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StatuspageSink } from "../src/status/statuspageSink";
import { __setStatuspageOptions, proposeStatuspageUpdate } from "../src/status/statuspageGate";
import { buildStatusSink, D1Db } from "../src/status";
import { applyReaction, applySuggestionButton, recordSuggestion } from "../src/incidents/suggestions";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { FakeSlackClient } from "../src/clients/fakeSlack";

const INC = "inc_statuspage";
const CHAN = "C_STATUSPAGE";
const CSL = "U_SUPPORTLEAD";

interface Call {
  method: string;
  url: string;
  auth: string | null;
  body: any;
}

/** A tiny fake of the Statuspage incidents API. `fail` scripts error statuses. */
function fakeStatuspage(fail: number[] = []) {
  const calls: Call[] = [];
  let n = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", url, auth: new Headers(init?.headers).get("authorization"), body });
    const status = fail.shift();
    if (status) return new Response("slow down", { status });
    const id = url.match(/\/incidents\/([^/]+)$/)?.[1] ?? `sp${++n}`;
    return Response.json({
      id,
      name: body?.incident?.name ?? "x",
      status: body?.incident?.status ?? "investigating",
      shortlink: `https://stspg.io/${id}`,
      created_at: "2026-12-03T00:00:00Z",
    });
  }) as typeof fetch;
  return { calls, fetchFn };
}

const spEnv = (extra: Record<string, string> = {}) =>
  ({ ...env, STATUSPAGE_API_KEY: "key123", STATUSPAGE_PAGE_ID: "page1", ...extra }) as any;

async function seed(severity: string, withLead = true) {
  await env.DB.prepare("INSERT OR REPLACE INTO incidents (id, name, status, severity, created_at) VALUES (?, 'Checkout down', 'investigating', ?, '2026-12-03T00:00:00Z')")
    .bind(INC, severity)
    .run();
  await env.DB.prepare("INSERT OR IGNORE INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)").bind(CHAN, INC, INC).run();
  if (withLead) {
    await env.DB.prepare("INSERT OR IGNORE INTO incident_roles (incident_id, role, slack_user_id) VALUES (?, 'customer_support_lead', ?)").bind(INC, CSL).run();
  }
}

async function clean() {
  for (const t of ["incident_suggestions", "incident_external_links", "incident_roles", "incident_channels", "incident_updates"]) {
    await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(INC).run();
  }
  await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(INC).run();
}

async function suggestions() {
  return (
    await env.DB.prepare("SELECT ts, status, decided_by FROM incident_suggestions WHERE incident_id = ? AND kind = 'statuspage_update' ORDER BY created_at")
      .bind(INC)
      .all<{ ts: string; status: string; decided_by: string | null }>()
  ).results;
}

describe("StatuspageSink against a fake API", () => {
  beforeEach(async () => {
    await clean();
    await seed("sev1");
  });
  afterEach(clean);

  it("creates and links the Statuspage incident on the first update, then patches it", async () => {
    const sp = fakeStatuspage();
    const sink = new StatuspageSink("key123", "page1", new D1Db(env.DB), { fetch: sp.fetchFn, sleep: async () => {} });
    await sink.appendIncidentUpdate(INC, "We're looking into failed payments.", "investigating");
    await sink.appendIncidentUpdate(INC, "Fixed and watching.", "monitoring");

    expect(sp.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://api.statuspage.io/v1/pages/page1/incidents",
      "PATCH https://api.statuspage.io/v1/pages/page1/incidents/sp1",
    ]);
    expect(sp.calls[0].auth).toBe("OAuth key123");
    expect(sp.calls[0].body).toEqual({ incident: { name: "Checkout down", status: "investigating", body: "We're looking into failed payments." } });
    expect(sp.calls[1].body).toEqual({ incident: { status: "monitoring", body: "Fixed and watching." } });
    expect(await sink.linkedId(INC)).toBe("sp1");
  });

  it("backs off and retries on a rate limit, then gives up", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const ok = fakeStatuspage([429, 420]);
    await new StatuspageSink("k", "page1", new D1Db(env.DB), { fetch: ok.fetchFn, sleep }).appendIncidentUpdate(INC, "x", "investigating");
    expect(ok.calls).toHaveLength(3);
    expect(waits).toEqual([1000, 2000]);

    await clean();
    await seed("sev1");
    const bad = fakeStatuspage([429, 429, 429, 429]);
    const sink = new StatuspageSink("k", "page1", new D1Db(env.DB), { fetch: bad.fetchFn, sleep: async () => {} });
    await expect(sink.appendIncidentUpdate(INC, "x", "investigating")).rejects.toThrow(/HTTP 429/);
    expect(await sink.linkedId(INC)).toBeNull();
  });

  it("is not part of the automatic fan-out, even when configured", async () => {
    const sink = buildStatusSink(new D1Db(env.DB), { STATUSPAGE_API_KEY: "k", STATUSPAGE_PAGE_ID: "p" });
    // An internal-only sink writes without any outbound call (no fetch is stubbed).
    await sink.appendIncidentUpdate(INC, "internal only", "identified");
    const row = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ?").bind(INC).first<{ body: string }>();
    expect(row?.body).toBe("internal only");
  });
});

describe("the 👍 gate", () => {
  let slack: FakeSlackClient;
  let sp: ReturnType<typeof fakeStatuspage>;
  beforeEach(async () => {
    await clean();
    slack = new FakeSlackClient(false);
    sp = fakeStatuspage();
    __setStatuspageOptions({ fetch: sp.fetchFn, sleep: async () => {} });
    __setDeclareSlackClient(() => slack);
  });
  afterEach(async () => {
    __setStatuspageOptions(undefined);
    __setDeclareSlackClient(undefined);
    await clean();
  });

  it("does nothing when Statuspage isn't configured", async () => {
    await seed("sev1");
    const out = await proposeStatuspageUpdate(env as any, slack, INC, { body: "x", status: "investigating" });
    expect(out).toEqual({ posted: false, reason: "not_configured" });
    expect(slack.posted).toHaveLength(0);
  });

  it("skips incidents below the severity threshold", async () => {
    await seed("sev3");
    expect(await proposeStatuspageUpdate(spEnv(), slack, INC, { body: "x", status: "investigating" })).toEqual({ posted: false, reason: "below_threshold" });
    // ...unless the threshold is lowered.
    const out = await proposeStatuspageUpdate(spEnv({ STATUSPAGE_MIN_SEVERITY: "sev3" }), slack, INC, { body: "x", status: "investigating" });
    expect(out.posted).toBe(true);
  });

  it("asks the Support Lead, and Publish publishes to Statuspage", async () => {
    await seed("sev2");
    const out = await proposeStatuspageUpdate(spEnv(), slack, INC, { body: "Payments are failing for some customers.", status: "identified" });
    if (!out.posted) throw new Error("expected a proposal");
    expect(slack.posted[0].text).toContain(`<@${CSL}>, publish`);
    const actions = (slack.postedBlocks[0].blocks as any[]).find((b) => b.type === "actions");
    expect(actions.elements.map((e: any) => e.action_id)).toEqual(["sp_publish", "sp_skip"]);
    expect(slack.reactions).toHaveLength(0);
    expect(slack.posted[0].text).toContain("> Payments are failing for some customers.");
    expect(sp.calls).toHaveLength(0); // nothing goes out before the 👍

    // A stray 👍 does nothing on a button prompt.
    expect(await applyReaction(spEnv(), CHAN, out.ts, "+1", "U_APPROVER")).toEqual({ result: "ignored", reason: "buttons_only" });
    expect(sp.calls).toHaveLength(0);

    const res = await applySuggestionButton(spEnv(), CHAN, out.ts, "statuspage_update", true, "U_APPROVER");
    expect(res).toEqual({ result: "accepted", kind: "statuspage_update" });
    expect(sp.calls).toHaveLength(1);
    expect(sp.calls[0].body.incident).toMatchObject({ status: "identified", body: "Payments are failing for some customers." });
    expect(slack.posted.at(-1)!.text).toContain("Published to Statuspage, approved by <@U_APPROVER>");
    // The proposal keeps its text, loses its buttons, and says who approved it.
    const upd = slack.updated.find((u) => u.ts === out.ts)!;
    expect(upd.text).toContain("Approved for customers by <@U_APPROVER>");
    expect(upd.text).toContain("> Payments are failing for some customers.");
    expect((upd.blocks as any[]).some((b) => b.type === "actions")).toBe(false);
    const link = await env.DB.prepare("SELECT external_key, created_by FROM incident_external_links WHERE incident_id = ? AND provider = 'statuspage'").bind(INC).first();
    expect(link).toEqual({ external_key: "sp1", created_by: "slack:U_APPROVER" });
    const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE target_id = ? ORDER BY at").bind(INC).all<{ action: string }>();
    expect(audit.results.map((r) => r.action)).toEqual(["suggestion.accept", "statuspage.publish"]);
  });

  it("Skip skips it, and a newer proposal supersedes an older pending one", async () => {
    await seed("sev1", false);
    const first = await proposeStatuspageUpdate(spEnv(), slack, INC, { body: "one", status: "investigating" });
    const second = await proposeStatuspageUpdate(spEnv(), slack, INC, { body: "two", status: "identified" });
    if (!first.posted || !second.posted) throw new Error("expected proposals");
    expect(slack.posted[0].text).toContain("Publish this to customers, or skip it?");
    // The superseded prompt loses its buttons right away.
    const sup = slack.updated.find((u) => u.ts === first.ts)!;
    expect(sup.text).toContain("Superseded by a newer update");
    expect((sup.blocks as any[]).some((b) => b.type === "actions")).toBe(false);
    expect((await suggestions()).map((s) => s.status)).toEqual(["rejected", "pending"]);

    // Publish on the superseded one does nothing.
    expect(await applySuggestionButton(spEnv(), CHAN, first.ts, "statuspage_update", true, "U_X")).toEqual({ result: "ignored", reason: "already_decided" });
    expect(await applySuggestionButton(spEnv(), CHAN, second.ts, "statuspage_update", false, "U_X")).toEqual({ result: "rejected", kind: "statuspage_update" });
    expect(slack.updated.filter((u) => u.ts === second.ts).at(-1)!.text).toContain("Skipped by <@U_X>");
    expect(sp.calls).toHaveLength(0);
  });

  it("a legacy 👍 proposal still publishes on 👍 and clears the bot's seeded reactions", async () => {
    await seed("sev1");
    const ts = await slack.postMessage(CHAN, "legacy proposal");
    await recordSuggestion(spEnv(), { incidentId: INC, channel: CHAN, ts, kind: "statuspage_update", payload: { body: "old", status: "investigating" } });
    await slack.addReaction(CHAN, ts, "+1");
    await slack.addReaction(CHAN, ts, "x");
    expect(await applyReaction(spEnv(), CHAN, ts, "+1", "U_APPROVER")).toEqual({ result: "accepted", kind: "statuspage_update" });
    expect(sp.calls).toHaveLength(1);
    expect(slack.reactions.filter((r) => r.ts === ts)).toHaveLength(0);
  });

  it("reports a failed publish in the channel", async () => {
    await seed("sev1");
    const down = fakeStatuspage([500]);
    __setStatuspageOptions({ fetch: down.fetchFn, sleep: async () => {} });
    const out = await proposeStatuspageUpdate(spEnv(), slack, INC, { body: "x", status: "investigating" });
    if (!out.posted) throw new Error("expected a proposal");
    await applySuggestionButton(spEnv(), CHAN, out.ts, "statuspage_update", true, "U_APPROVER");
    expect(slack.posted.at(-1)!.text).toContain("Publishing to Statuspage failed");
  });
});
