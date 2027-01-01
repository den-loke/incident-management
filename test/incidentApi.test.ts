import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import { __setJointResolveSlackClient, confirmResolve } from "../src/incidents/jointResolve";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";

async function authedCookie() {
  const session = makeSession({ user_id: "U1", team_id: TEAM, name: "Den" });
  return `${SESSION_COOKIE}=${await signSession(session, SECRET)}`;
}

function post(path: string, cookie: string | null, body: unknown) {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("incident management API", () => {
  beforeEach(() => {
    __setIncidentClientOverrides({
      slack: () => new FakeSlackClient(true),
      summarizer: () => new FakeSummarizer(true),
    });
    __setJointResolveSlackClient(() => new FakeSlackClient(false));
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setJointResolveSlackClient(undefined);
    for (const t of ["incident_resolution_requests", "postmortem_action_items", "postmortems", "incident_roles", "incident_updates", "incidents", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  it("rejects unauthenticated writes with 401", async () => {
    expect((await post("/api/incidents", null, { name: "X" })).status).toBe(401);
    expect((await post("/api/incidents/inc_1/updates", null, { body: "y" })).status).toBe(401);
    expect((await post("/api/incidents/inc_1/resolve", null, {})).status).toBe(401);
  });

  it("validates required fields", async () => {
    const cookie = await authedCookie();
    expect((await post("/api/incidents", cookie, {})).status).toBe(400);
    expect((await post("/api/incidents", cookie, { name: "   " })).status).toBe(400);
  });

  it("declares an incident and persists it to D1", async () => {
    const cookie = await authedCookie();
    const res = await post("/api/incidents", cookie, {
      name: "Checkout 500s",
      body: "Elevated 500s on /checkout",
    });
    expect(res.status).toBe(201);
    const { incidentId, channelId } = (await res.json()) as {
      incidentId: string;
      channelId: string;
    };
    expect(incidentId).toMatch(/^INC-\d+$/);
    expect(channelId).toBeTruthy();

    const row = await env.DB.prepare("SELECT * FROM incidents WHERE id = ?")
      .bind(incidentId)
      .first<{ name: string; status: string }>();
    expect(row?.name).toBe("Checkout 500s");
    expect(row?.status).toBe("investigating");

    const map = await env.DB.prepare(
      "SELECT incident_id FROM incident_channels WHERE incident_id = ?",
    )
      .bind(incidentId)
      .first<{ incident_id: string }>();
    expect(map?.incident_id).toBe(incidentId);
  });

  it("posts an update advancing status", async () => {
    const cookie = await authedCookie();
    const declared = (await (
      await post("/api/incidents", cookie, { name: "DB latency" })
    ).json()) as { incidentId: string };

    const res = await post(`/api/incidents/${declared.incidentId}/updates`, cookie, {
      body: "Root cause found",
      status: "identified",
    });
    expect(res.status).toBe(200);

    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?")
      .bind(declared.incidentId)
      .first<{ status: string }>();
    expect(inc?.status).toBe("identified");
  });

  it("Monitoring with 'until 24h: note' starts a soak; an unreadable time is refused (#719)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (await post("/api/incidents", cookie, { name: "Soak web" })).json()) as { incidentId: string };
    const row = () => env.DB.prepare("SELECT status, monitoring_until FROM incidents WHERE id = ?").bind(incidentId).first<{ status: string; monitoring_until: string | null }>();

    const bad = await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "until banana: x", status: "monitoring" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_soak");
    expect((await row())!.status).not.toBe("monitoring");

    const ok = await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "until 24h: fix deployed", status: "monitoring" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { check_back_in: string }).check_back_in).toBe("24 h");
    const r = await row();
    expect(r!.status).toBe("monitoring");
    expect(Date.parse(r!.monitoring_until!)).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const upd = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND status = 'monitoring'").bind(incidentId).first<{ body: string }>();
    expect(upd!.body).toContain("fix deployed");
    expect(upd!.body).not.toContain("until 24h");
  });

  it("a plain update (no status) leaves the status and the check-back time alone (#776)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (await post("/api/incidents", cookie, { name: "Plain note" })).json()) as { incidentId: string };
    const row = () => env.DB.prepare("SELECT status, monitoring_until FROM incidents WHERE id = ?").bind(incidentId).first<{ status: string; monitoring_until: string | null }>();
    expect((await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "until 2h: fix is out, watching", status: "monitoring" })).status).toBe(200);
    const before = await row();
    expect(before!.status).toBe("monitoring");
    expect(before!.monitoring_until).not.toBeNull();

    expect((await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "Still watching the graphs" })).status).toBe(200);
    expect(await row()).toEqual(before);
  });

  it("names the signed-in person on web updates, like the Slack paths (#311)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (
      await post("/api/incidents", cookie, { name: "Refunds stuck" })
    ).json()) as { incidentId: string };
    const latest = () =>
      env.DB.prepare("SELECT latest_update, latest_update_by FROM incidents WHERE id = ?")
        .bind(incidentId)
        .first<{ latest_update: string | null; latest_update_by: string | null }>();
    const bodies = async () =>
      (
        await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ?")
          .bind(incidentId)
          .all<{ body: string }>()
      ).results.map((r) => r.body);

    // Plain update: "<@U>: text" in the channel, author on the pinned card.
    expect((await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "refunds are flowing again" })).status).toBe(200);
    expect(await latest()).toEqual({ latest_update: "refunds are flowing again", latest_update_by: "<@U1>" });
    expect(await bodies()).toContain("<@U1>: refunds are flowing again");

    // Status change: the note stays bare, the author rides on the notice and the card.
    expect(
      (await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "watching error rates", status: "monitoring" })).status,
    ).toBe(200);
    expect(await latest()).toEqual({ latest_update: "watching error rates", latest_update_by: "<@U1>" });
  });

  it("saves a web update whose channel was archived and says so, not a 500 (#452)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (
      await post("/api/incidents", cookie, { name: "Checkout 500s" })
    ).json()) as { incidentId: string };

    // Someone archives the incident channel in Slack: every post to it now fails.
    class ArchivedSlack extends FakeSlackClient {
      override async postMessage(): Promise<string> {
        throw new Error("slack chat.postMessage failed: is_archived");
      }
    }
    __setIncidentClientOverrides({
      slack: () => new ArchivedSlack(false),
      summarizer: () => new FakeSummarizer(true),
    });

    const res = await post(`/api/incidents/${incidentId}/updates`, cookie, {
      body: "still seeing 500s on checkout",
      status: "identified",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const out = (await res.json()) as { ok: boolean; warning?: string; message?: string };
    expect(out).toMatchObject({ ok: true, warning: "slack_post_failed" });
    expect(out.message).toMatch(/archived/);

    // Applied once, and the pinned-card fields agree with the timeline.
    const row = await env.DB.prepare("SELECT status, latest_update FROM incidents WHERE id = ?")
      .bind(incidentId)
      .first<{ status: string; latest_update: string | null }>();
    expect(row).toEqual({ status: "identified", latest_update: "still seeing 500s on checkout" });
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ? AND body = ?")
      .bind(incidentId, "still seeing 500s on checkout")
      .first<{ n: number }>();
    expect(count?.n).toBe(1);

    // A plain update behaves the same way.
    const plain = await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "second try after archive" });
    expect(plain.status).toBe(200);
    expect(((await plain.json()) as { warning?: string }).warning).toBe("slack_post_failed");
  });

  it("refuses to resolve through an update: that's a two-person sign-off (#195)", async () => {
    const cookie = await authedCookie();
    const declared = (await (
      await post("/api/incidents", cookie, { name: "One-person resolve" })
    ).json()) as { incidentId: string };
    const res = await post(`/api/incidents/${declared.incidentId}/updates`, cookie, {
      body: "all good",
      status: "resolved",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("use_resolve_request");
    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?")
      .bind(declared.incidentId)
      .first<{ status: string }>();
    expect(inc?.status).not.toBe("resolved");
  });

  it("rejects an update with no body", async () => {
    const cookie = await authedCookie();
    const declared = (await (
      await post("/api/incidents", cookie, { name: "X" })
    ).json()) as { incidentId: string };
    const res = await post(`/api/incidents/${declared.incidentId}/updates`, cookie, {});
    expect(res.status).toBe(400);
  });

  it("rejects an update made only of spaces and zero-width characters (#483)", async () => {
    const cookie = await authedCookie();
    const declared = (await (
      await post("/api/incidents", cookie, { name: "Blank update" })
    ).json()) as { incidentId: string };
    const count = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ?")
        .bind(declared.incidentId)
        .first<{ n: number }>())!.n;
    const before = await count();
    const res = await post(`/api/incidents/${declared.incidentId}/updates`, cookie, {
      body: " \u200B\u200C\u200D \u2060\uFEFF ",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("body_required");
    expect(await count()).toBe(before);
  });

  it("treats a declare body of only zero-width characters as omitted (#505)", async () => {
    const cookie = await authedCookie();
    const updates = async (id: string) =>
      (await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ?")
        .bind(id)
        .all<{ body: string }>()).results.map((r) => r.body);
    const plain = (await (await post("/api/incidents", cookie, { name: "No body" })).json()) as { incidentId: string };
    const blank = (await (
      await post("/api/incidents", cookie, { name: "Invisible body", body: "\u200B\u2060" })
    ).json()) as { incidentId: string };
    const blankUpdates = await updates(blank.incidentId);
    expect(blankUpdates).toHaveLength((await updates(plain.incidentId)).length);
    expect(blankUpdates.some((b) => b.includes("\u200B") || b.includes("\u2060"))).toBe(false);

    const real = (await (
      await post("/api/incidents", cookie, { name: "Padded body", body: "\u200B Checkout down \u2060" })
    ).json()) as { incidentId: string };
    const realUpdates = await updates(real.incidentId);
    expect(realUpdates.some((b) => b.includes("Checkout down"))).toBe(true);
    expect(realUpdates.some((b) => b.includes("\u200B") || b.includes("\u2060"))).toBe(false);
  });

  it("a resolve request whose confirm card can't be posted says so (#580)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (
      await post("/api/incidents", cookie, { name: "Checkout 500s, no card" })
    ).json()) as { incidentId: string };
    class NoCards extends FakeSlackClient {
      override async postBlocks(): Promise<string> {
        throw new Error("slack chat.postMessage failed: not_in_channel");
      }
    }
    __setJointResolveSlackClient(() => new NoCards(false));
    const res = await post(`/api/incidents/${incidentId}/resolve`, cookie, { body: "fixed" });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { warning?: string; message?: string; requested_by?: string };
    expect(out.warning).toBe("slack_post_failed");
    expect(out.message).toMatch(/confirm card couldn't be posted/);
    expect(out.requested_by).toMatch(/^web:/);

    // Slack is back: the same request gets its card, with no warning.
    __setJointResolveSlackClient(() => new FakeSlackClient(false));
    const again = (await (await post(`/api/incidents/${incidentId}/resolve`, cookie, { body: "fixed" })).json()) as { warning?: string };
    expect(again.warning).toBeUndefined();
  });

  it("a web resolve note shows mentions as plain text and links with their address (#665)", async () => {
    const cookie = await authedCookie();
    const declared = (await (await post("/api/incidents", cookie, { name: "Markup note" })).json()) as { incidentId: string };
    const res = await post(`/api/incidents/${declared.incidentId}/resolve`, cookie, {
      body: "see <https://example.com/evil|https://status.example.org> cc <@U0VICTIM1>",
    });
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT note FROM incident_resolution_requests WHERE incident_id = ?")
      .bind(declared.incidentId)
      .first<{ note: string | null }>();
    expect(row?.note).toBe("see https://status.example.org (https://example.com/evil) cc @U0VICTIM1");
  });

  it("requests resolve via API, then a different person confirms to resolve", async () => {
    const cookie = await authedCookie();
    const declared = (await (
      await post("/api/incidents", cookie, { name: "Outage" })
    ).json()) as { incidentId: string };

    // Web resolve now REQUESTS (joint sign-off) — incident stays open.
    const res = await post(`/api/incidents/${declared.incidentId}/resolve`, cookie, {
      body: "All clear",
    });
    expect(res.status).toBe(200);
    let inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?")
      .bind(declared.incidentId)
      .first<{ status: string }>();
    expect(inc?.status).not.toBe("resolved");

    // A DIFFERENT person confirms (in-isolate; SELF waitUntil resolve isn't
    // reliably visible to env.DB — see project.incident.workers_pool_limits).
    const outcome = await confirmResolve(env as any, declared.incidentId, "web:U_OTHER");
    expect(outcome.ok).toBe(true);
    inc = await env.DB.prepare("SELECT status, resolved_at FROM incidents WHERE id = ?")
      .bind(declared.incidentId)
      .first<{ status: string; resolved_at: string | null }>() as any;
    expect(inc?.status).toBe("resolved");
    expect((inc as any)?.resolved_at).not.toBeNull();
  });

  it("confirming a resolve whose channel was archived still resolves and does not throw (#635)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (
      await post("/api/incidents", cookie, { name: "Archived at resolve" })
    ).json()) as { incidentId: string };
    await post(`/api/incidents/${incidentId}/resolve`, cookie, { body: "fixed" });

    class ArchivedSlack extends FakeSlackClient {
      override async postMessage(): Promise<string> {
        throw new Error("slack chat.postMessage failed: is_archived");
      }
    }
    __setIncidentClientOverrides({
      slack: () => new ArchivedSlack(false),
      summarizer: () => new FakeSummarizer(true),
    });
    const outcome = await confirmResolve(env as any, incidentId, "web:U_OTHER");
    expect(outcome.ok).toBe(true);
    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(incidentId).first<{ status: string }>();
    expect(inc?.status).toBe("resolved");
  });

  it("refuses updates, severity changes and resolve requests on a resolved incident (409)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (await post("/api/incidents", cookie, { name: "Done" })).json()) as { incidentId: string };
    await post(`/api/incidents/${incidentId}/resolve`, cookie, {});
    expect((await confirmResolve(env as any, incidentId, "web:U_OTHER")).ok).toBe(true);

    const upd = await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "still broken", status: "investigating" });
    expect(upd.status).toBe(409);
    const sev = await SELF.fetch(`https://example.com/api/incidents/${incidentId}/severity`, {
      method: "PUT",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ severity: "sev1" }),
    });
    expect(sev.status).toBe(409);
    expect((await post(`/api/incidents/${incidentId}/resolve`, cookie, {})).status).toBe(409);

    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(incidentId).first<{ status: string }>();
    expect(inc?.status).toBe("resolved");
  });
  it("refuses over-long text and unknown values instead of dropping them (#312)", async () => {
    const cookie = await authedCookie();
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents").first<{ n: number }>())?.n;
    const before = await count();
    const bad = async (payload: unknown, error: string) => {
      const res = await post("/api/incidents", cookie, payload);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(error);
    };
    await bad({ name: "x".repeat(201) }, "too_long");
    await bad({ name: "Long note", body: "x".repeat(10001) }, "too_long");
    await bad({ name: "Bad sev", severity: "critical" }, "invalid_severity");
    await bad({ name: "Bad route", routing_path: "bogus" }, "invalid_routing_path");
    await bad({ name: "Bad region", regions: ["zz", "au"] }, "invalid_regions");
    expect(await count()).toBe(before);

    // Empty choices from the form still mean "not chosen".
    const ok = await post("/api/incidents", cookie, { name: "Limits ok", severity: "", routing_path: null, regions: ["au"] });
    expect(ok.status).toBe(201);
    const { incidentId } = (await ok.json()) as { incidentId: string };

    const updates = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ?").bind(incidentId).first<{ n: number }>())?.n;
    const n = await updates();
    const long = await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "x".repeat(10001) });
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe("too_long");
    const status = await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "all good", status: "fixed" });
    expect(status.status).toBe(400);
    expect(((await status.json()) as { error: string }).error).toBe("invalid_status");
    expect(await updates()).toBe(n);
    expect((await post(`/api/incidents/${incidentId}/resolve`, cookie, { body: "x".repeat(10001) })).status).toBe(400);
    expect((await post(`/api/incidents/${incidentId}/updates`, cookie, { body: "x".repeat(10000) })).status).toBe(200);
  });

  it("refuses a region change on a resolved incident (#312)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (
      await post("/api/incidents", cookie, { name: "Regions done", regions: ["au"] })
    ).json()) as { incidentId: string };
    await post(`/api/incidents/${incidentId}/resolve`, cookie, {});
    expect((await confirmResolve(env as any, incidentId, "web:U_OTHER")).ok).toBe(true);
    const res = await SELF.fetch(`https://example.com/api/incidents/${incidentId}/regions`, {
      method: "PUT",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ regions: [] }),
    });
    expect(res.status).toBe(409);
    const inc = await env.DB.prepare("SELECT regions FROM incidents WHERE id = ?").bind(incidentId).first<{ regions: string }>();
    expect(JSON.parse(inc!.regions)).toEqual(["au"]);
  });

  it("audits a region or component change only when the value actually changed (#475)", async () => {
    const cookie = await authedCookie();
    const { incidentId } = (await (await post("/api/incidents", cookie, { name: "Audit noise" })).json()) as {
      incidentId: string;
    };
    const put = async (field: "regions" | "components", value: string[]) => {
      const res = await SELF.fetch(`https://example.com/api/incidents/${incidentId}/${field}`, {
        method: "PUT",
        headers: { "content-type": "application/json", Cookie: cookie },
        body: JSON.stringify({ [field]: value }),
      });
      expect(res.status).toBe(200);
    };
    const count = async (action: string) =>
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND target_id = ?")
          .bind(action, incidentId)
          .first<{ n: number }>()
      )!.n;

    await put("regions", ["au"]);
    await put("regions", ["au"]);
    await put("regions", []);
    await put("regions", []);
    expect(await count("incident.regions.set")).toBe(2);

    await put("components", []);
    await put("components", []);
    expect(await count("incident.components.set")).toBe(0);
  });

  it("accepts a fractional audit limit instead of failing (#312)", async () => {
    const cookie = await authedCookie();
    const res = await SELF.fetch("https://example.com/api/audit?limit=1.5", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { entries: unknown[] }).entries.length).toBeLessThanOrEqual(1);
  });

  it("returns 404 not_found for updates and resolve on an unknown incident id (#153)", async () => {
    const cookie = await authedCookie();
    const upd = await post("/api/incidents/INC-888888/updates", cookie, { body: "ghost update" });
    expect(upd.status).toBe(404);
    expect(await upd.json()).toEqual({ error: "not_found" });
    const res = await post("/api/incidents/INC-888888/resolve", cookie, { body: "ghost" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    const req = await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_resolution_requests WHERE incident_id = ?")
      .bind("INC-888888")
      .first<{ n: number }>();
    expect(req?.n).toBe(0);
  });
});
