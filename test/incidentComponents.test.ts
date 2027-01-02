import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { readRegions } from "../src/incidents/regions";
import { overlayIncidents } from "../src/incidents/incidentComponents";

const SECRET = "e2e-signing-secret";

async function cookie() {
  const session = makeSession({ user_id: "U_COMP", team_id: "T_E2E", name: "Den" });
  return `${SESSION_COOKIE}=${await signSession(session, SECRET)}`;
}

async function call(method: string, path: string, body?: unknown) {
  return SELF.fetch(`https://example.com${path}`, {
    method,
    headers: { "content-type": "application/json", Cookie: await cookie() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function statusOf(id: string) {
  const res = await call("GET", "/api/status");
  const body = (await res.json()) as { components: { id: string; status: string; incident?: { id: string } }[] };
  return body.components.find((c) => c.id === id)!;
}

describe("incident affected components (#231)", () => {
  const clean = async () => {
    for (const t of ["incident_channels", "incident_updates", "incidents", "audit_log"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    await env.DB.prepare("UPDATE components SET status = 'operational'").run();
  };
  beforeEach(async () => {
    __setIncidentClientOverrides({ slack: () => new FakeSlackClient(true), summarizer: () => new FakeSummarizer(true) });
    await clean();
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    await clean();
  });

  it("refuses a name that is only a drill tag (#347)", async () => {
    const res = await call("POST", "/api/incidents", { name: " [E2E] " });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "name_required" });
  });

  it("refuses a drill tag padded with zero-width characters, drill or not (#486)", async () => {
    for (const body of [{ name: "[E2E] \u200B\u200B" }, { name: "\u200B[E2E]\u2060", drill: true }, { name: "\u200B\u200D" }]) {
      const res = await call("POST", "/api/incidents", body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "name_required" });
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents").first()).toEqual({ n: 0 });
  });

  it("declaring with a component shows it degraded and linked, then operational after resolve", async () => {
    const res = await call("POST", "/api/incidents", { name: "Orders failing", severity: "sev1", components: ["cmp_ordering"] });
    expect(res.status).toBe(201);
    const { incidentId } = (await res.json()) as { incidentId: string };
    const during = await statusOf("cmp_ordering");
    expect(during.status).toBe("degraded_performance");
    expect(during.incident?.id).toBe(incidentId);
    expect((await statusOf("cmp_payments")).status).toBe("operational");

    await env.DB.prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ?").bind(new Date().toISOString(), incidentId).run();
    expect((await statusOf("cmp_ordering")).status).toBe("operational");
  });

  it("an edit sent with its starting list keeps another person's change (#792)", async () => {
    const { incidentId } = (await (await call("POST", "/api/incidents", { name: "Two editors" })).json()) as { incidentId: string };
    const comps = async () => {
      const r = await env.DB.prepare("SELECT components FROM incidents WHERE id = ?").bind(incidentId).first<{ components: string }>();
      return JSON.parse(r!.components) as string[];
    };
    // Person A opened the editor on [] ; person B then marks ordering.
    expect((await call("PUT", `/api/incidents/${incidentId}/components`, { components: ["cmp_ordering"] })).status).toBe(200);
    // A ticks payments only, sending the list A started from.
    const res = await call("PUT", `/api/incidents/${incidentId}/components`, { components: ["cmp_payments"], base_components: [] });
    expect(res.status).toBe(200);
    expect((await comps()).sort()).toEqual(["cmp_ordering", "cmp_payments"]);
    // A removing ordering (started from both) removes only that.
    await call("PUT", `/api/incidents/${incidentId}/components`, { components: ["cmp_payments"], base_components: ["cmp_ordering", "cmp_payments"] });
    expect(await comps()).toEqual(["cmp_payments"]);
    // A malformed base is refused.
    expect((await call("PUT", `/api/incidents/${incidentId}/components`, { components: [], base_components: "x" })).status).toBe(400);
  });

  it("regions edits keep another person's change, and clearing means all (#792)", async () => {
    const { incidentId } = (await (await call("POST", "/api/incidents", { name: "Two region editors" })).json()) as { incidentId: string };
    const regs = async () => {
      const r = await env.DB.prepare("SELECT regions FROM incidents WHERE id = ?").bind(incidentId).first<{ regions: string }>();
      return readRegions(r?.regions);
    };
    // Person A opened the editor while all regions were set; B then sets Australia.
    await call("PUT", `/api/incidents/${incidentId}/regions`, { regions: ["au"] });
    // A ticks Singapore only, sending the list A started from.
    await call("PUT", `/api/incidents/${incidentId}/regions`, { regions: ["sg"], base_regions: [] });
    expect(await regs()).toEqual(["au", "sg"]);
    // Clearing back to "all" is still all.
    await call("PUT", `/api/incidents/${incidentId}/regions`, { regions: [], base_regions: ["au", "sg"] });
    expect(await regs()).toEqual([]);
  });

  it("changing the ticks mid-incident updates the page, and unknown ids are rejected", async () => {
    const { incidentId } = (await (await call("POST", "/api/incidents", { name: "Slow payments" })).json()) as { incidentId: string };
    expect((await statusOf("cmp_payments")).status).toBe("operational");
    expect((await call("PUT", `/api/incidents/${incidentId}/components`, { components: ["cmp_payments"] })).status).toBe(200);
    expect((await statusOf("cmp_payments")).status).toBe("degraded_performance");
    expect((await call("PUT", `/api/incidents/${incidentId}/components`, { components: ["cmp_nope"] })).status).toBe(400);
    expect((await call("PUT", `/api/incidents/${incidentId}/components`, { components: [] })).status).toBe(200);
    expect((await statusOf("cmp_payments")).status).toBe("operational");
  });

  it("a missing or null list is refused and changes nothing; only [] clears (#568)", async () => {
    // Declaring without components still works.
    const declared = await call("POST", "/api/incidents", { name: "Loyalty points late" });
    expect(declared.status).toBe(201);
    const { incidentId } = (await declared.json()) as { incidentId: string };
    const path = `/api/incidents/${incidentId}/components`;
    const stored = async () =>
      (await env.DB.prepare("SELECT components FROM incidents WHERE id = ?").bind(incidentId).first<{ components: string }>())!.components;

    expect((await call("PUT", path, { components: ["cmp_loyalty"] })).status).toBe(200);
    for (const body of [{}, { component: ["cmp_loyalty"] }, { components: null }]) {
      const res = await call("PUT", path, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_components");
      expect(await stored()).toBe('["cmp_loyalty"]');
    }
    expect((await call("PUT", path, { components: [] })).status).toBe(200);
    expect(await stored()).toBe("[]");
  });

  it("an incident wins over a running maintenance window while open, and maintenance shows again after", async () => {
    await env.DB.prepare("UPDATE components SET status = 'under_maintenance' WHERE id = 'cmp_loyalty'").run();
    const { incidentId } = (await (await call("POST", "/api/incidents", { name: "Loyalty down", components: ["cmp_loyalty"] })).json()) as { incidentId: string };
    expect((await statusOf("cmp_loyalty")).status).toBe("degraded_performance");
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    expect((await statusOf("cmp_loyalty")).status).toBe("under_maintenance");
  });

  it("drill incidents never change components, and resolved incidents refuse edits", async () => {
    const { incidentId } = (await (await call("POST", "/api/incidents", { name: "[drill] practice", components: ["cmp_office"] })).json()) as { incidentId: string };
    await env.DB.prepare("UPDATE incidents SET is_drill = 1 WHERE id = ?").bind(incidentId).run();
    expect((await statusOf("cmp_office")).status).toBe("operational");
    const rows = await overlayIncidents(env as any, [{ id: "cmp_office", name: "LOKE Office", status: "operational", updated_at: "" }]);
    expect(rows[0].status).toBe("operational");

    await env.DB.prepare("UPDATE incidents SET is_drill = 0, status = 'resolved' WHERE id = ?").bind(incidentId).run();
    expect((await call("PUT", `/api/incidents/${incidentId}/components`, { components: [] })).status).toBe(409);
  });
});
