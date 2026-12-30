import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import {
  __resetRegionsCache,
  activeRegions,
  parseRegions,
  readRegions,
  refreshRegions,
  regionsLabel,
} from "../src/incidents/regions";
import { parseComponentIds } from "../src/incidents/incidentComponents";
import { declareModalView } from "../src/stakeholders/service";
import { dispatchMcp } from "../src/mcp/server";
import type { Env } from "../src/env";

// Issue #465: the regions and components lists are editable settings with
// today's lists as seeded defaults. Ids never change or get reused, nothing is
// deleted (archive instead), and an empty region list still means all.

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";
const e = env as unknown as Env;

async function cookie() {
  return `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U_LISTS", team_id: TEAM, name: "Tester" }), SECRET)}`;
}
function call(method: string, path: string, c: string | null, body?: unknown) {
  return SELF.fetch(`https://example.com${path}`, {
    method,
    headers: { "content-type": "application/json", ...(c ? { Cookie: c } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function audit(action: string) {
  const r = await env.DB.prepare("SELECT actor, target_id, detail FROM audit_log WHERE action = ? ORDER BY at")
    .bind(action)
    .all<{ actor: string; target_id: string; detail: string }>();
  return r.results ?? [];
}

const SEEDED_REGIONS = [
  ["au", "Australia"],
  ["sg", "Singapore"],
  ["uk", "UK"],
  ["us", "USA"],
];

/** Put both lists back to the seeded defaults (other test files rely on them). */
async function reset() {
  await env.DB.prepare("DELETE FROM regions WHERE id NOT IN ('au', 'sg', 'uk', 'us')").run();
  for (const [i, [id, label]] of SEEDED_REGIONS.entries()) {
    await env.DB.prepare("UPDATE regions SET label = ?, position = ?, archived_at = NULL WHERE id = ?").bind(label, i, id).run();
  }
  await env.DB.prepare("DELETE FROM components WHERE id LIKE 'cmp_test_%' OR id LIKE 'cmp_gift%'").run();
  await env.DB.prepare("UPDATE components SET archived_at = NULL").run();
  await env.DB.prepare("UPDATE components SET name = 'Ordering' WHERE id = 'cmp_ordering'").run();
  await env.DB.prepare("DELETE FROM audit_log WHERE action LIKE 'region.%' OR action LIKE 'component.%'").run();
  __resetRegionsCache();
  await refreshRegions(e, true);
}

describe("editable regions and components (#465)", () => {
  beforeEach(reset);
  afterEach(async () => {
    await env.DB.prepare("DELETE FROM incidents WHERE name LIKE 'LISTS %'").run();
    await reset();
  });

  it("seeds the four regions with their ids and order, and the components", async () => {
    const rows = await env.DB.prepare("SELECT id, label FROM regions ORDER BY position").all<{ id: string; label: string }>();
    expect(rows.results.map((r) => [r.id, r.label])).toEqual(SEEDED_REGIONS);
    const c = await cookie();
    const comps = (await (await call("GET", "/api/lists/components", c)).json()) as { items: { id: string; archived: boolean }[] };
    expect(comps.items.map((i) => i.id)).toContain("cmp_ordering");
    expect(comps.items.every((i) => !i.archived)).toBe(true);
  });

  it("old stored region arrays still read the same", () => {
    expect(readRegions('["us"]')).toEqual(["us"]);
    expect(readRegions('["UK","au"]')).toEqual(["au", "uk"]);
    expect(readRegions("[]")).toEqual([]);
    expect(regionsLabel(readRegions('["sg"]'))).toBe("Singapore");
  });

  it("every list endpoint needs a session", async () => {
    expect((await call("GET", "/api/lists/regions", null)).status).toBe(401);
    expect((await call("POST", "/api/lists/regions", null, { label: "Mars" })).status).toBe(401);
    expect((await call("PATCH", "/api/lists/regions/au", null, { label: "Oz" })).status).toBe(401);
    expect((await call("PUT", "/api/lists/regions/order", null, { ids: ["us", "uk", "sg", "au"] })).status).toBe(401);
    expect((await call("POST", "/api/lists/components", null, { label: "Gift cards" })).status).toBe(401);
    const label = await env.DB.prepare("SELECT label FROM regions WHERE id = 'au'").first<{ label: string }>();
    expect(label?.label).toBe("Australia");
  });

  it("adds, renames and archives a region, each audited, and never reuses an id", async () => {
    const c = await cookie();
    const added = await call("POST", "/api/lists/regions", c, { label: "  New   Zealand " });
    expect(added.status).toBe(201);
    const { item } = (await added.json()) as { item: { id: string; label: string } };
    expect(item).toMatchObject({ id: "new_zealand", label: "New Zealand" });
    expect(activeRegions().map((r) => r.id)).toEqual(["au", "sg", "uk", "us", "new_zealand"]);

    expect((await call("POST", "/api/lists/regions", c, { label: "new zealand" })).status).toBe(409);
    expect((await call("POST", "/api/lists/regions", c, { label: " " })).status).toBe(400);
    expect((await call("POST", "/api/lists/regions", c, { label: "x".repeat(61) })).status).toBe(400);
    // Zero-width characters are not a label, and can't dodge the duplicate check (#513).
    const blank = await call("POST", "/api/lists/regions", c, { label: "\u200B\u200B" });
    expect(blank.status).toBe(400);
    expect(await blank.json()).toMatchObject({ error: "label_required" });
    expect((await call("POST", "/api/lists/regions", c, { label: "\u200BNew Zealand\u2060" })).status).toBe(409);
    expect((await call("PATCH", "/api/lists/regions/sg", c, { label: "\u200BUK" })).status).toBe(409);
    // ...and inside the label too (#515).
    expect((await call("PATCH", "/api/lists/regions/sg", c, { label: "U\u200BK" })).status).toBe(409);
    expect((await call("POST", "/api/lists/regions", c, { label: "New\u2060 Zealand" })).status).toBe(409);
    expect((await call("PATCH", "/api/lists/regions/sg", c, { label: "\u200B\u200C" })).status).toBe(400);

    const renamed = await call("PATCH", "/api/lists/regions/new_zealand", c, { label: "Aotearoa" });
    expect(renamed.status).toBe(200);
    expect(regionsLabel(["new_zealand"])).toBe("Aotearoa");

    expect((await call("PATCH", "/api/lists/regions/new_zealand", c, { archived: true })).status).toBe(200);
    // A new region with the archived one's old name gets a fresh id.
    const again = (await (await call("POST", "/api/lists/regions", c, { label: "New Zealand" })).json()) as { item: { id: string } };
    expect(again.item.id).toBe("new_zealand_2");

    expect((await audit("region.add")).map((a) => a.target_id)).toEqual(["new_zealand", "new_zealand_2"]);
    const rename = await audit("region.rename");
    expect(rename).toHaveLength(1);
    expect(rename[0].actor).toBe("web:U_LISTS");
    expect(JSON.parse(rename[0].detail)).toEqual({ label: "Aotearoa", before: "New Zealand" });
    expect((await audit("region.archive")).map((a) => a.target_id)).toEqual(["new_zealand"]);

    expect((await call("PATCH", "/api/lists/regions/new_zealand", c, { archived: false })).status).toBe(200);
    expect((await audit("region.restore")).map((a) => a.target_id)).toEqual(["new_zealand"]);
    expect((await call("PATCH", "/api/lists/regions/nope", c, { label: "x" })).status).toBe(404);
  });

  it("archived regions leave the pickers but stay named on old rows", async () => {
    const c = await cookie();
    expect((await call("PATCH", "/api/lists/regions/sg", c, { archived: true })).status).toBe(200);
    expect(activeRegions().map((r) => r.id)).toEqual(["au", "uk", "us"]);
    // Stored rows that name it still read and label it.
    expect(readRegions('["sg","uk"]')).toEqual(["sg", "uk"]);
    expect(regionsLabel(readRegions('["sg"]'))).toBe("Singapore");
    // Not pickable: Slack declare modal, web and parse.
    expect(JSON.stringify(declareModalView())).not.toContain('"value":"sg"');
    expect(parseRegions(["sg", "au"])).toEqual(["au"]);
    const res = await call("POST", "/api/incidents", c, { name: "LISTS archived pick", regions: ["sg"] });
    expect(res.status).toBe(400);
    // The status payload still names it, flagged, for old incidents.
    const status = (await (await call("GET", "/api/status", c)).json()) as { regions: { id: string; archived: boolean }[] };
    expect(status.regions.find((r) => r.id === "sg")).toMatchObject({ archived: true });
  });

  it("an empty region list still means all, including a region added later", async () => {
    const c = await cookie();
    const incidentId = "inc_lists_all";
    await env.DB.prepare("INSERT INTO incidents (id, name, status, created_at) VALUES (?, 'LISTS all', 'investigating', '2026-12-13T00:00:00Z')")
      .bind(incidentId)
      .run();
    await call("POST", "/api/lists/regions", c, { label: "Test Land" });
    const row = await env.DB.prepare("SELECT regions FROM incidents WHERE id = ?").bind(incidentId).first<{ regions: string }>();
    expect(readRegions(row?.regions)).toEqual([]);
    expect(regionsLabel(readRegions(row?.regions))).toBe("All regions");
    // Picking every active region (the new one too) collapses to all.
    expect(parseRegions(["au", "sg", "uk", "us", "test_land"])).toEqual([]);
    expect(parseRegions(["au", "sg", "uk", "us"])).toEqual(["au", "sg", "uk", "us"]);
    // With one archived, picking every active one is all again.
    await call("PATCH", "/api/lists/regions/test_land", c, { archived: true });
    expect(parseRegions(["au", "sg", "uk", "us"])).toEqual([]);
  });

  it("MCP region validation and schema follow the live list", async () => {
    const c = await cookie();
    await call("POST", "/api/lists/regions", c, { label: "Test Land" });
    await call("PATCH", "/api/lists/regions/us", c, { archived: true });
    const list = (await dispatchMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "t")) as any;
    const schema = JSON.parse(JSON.stringify(list.result.tools.find((t: any) => t.name === "raise_incident").inputSchema.properties.regions));
    expect(schema.items.enum).toEqual(["au", "sg", "uk", "test_land"]);
    expect(schema.description).toContain("test_land = Test Land");
    expect(schema.description).not.toContain("us = USA");
    const bad = (await dispatchMcp(
      e,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "raise_incident", arguments: { name: "LISTS mcp", regions: ["us"] } } },
      "t",
    )) as any;
    expect(JSON.stringify(bad)).toContain("regions must be a list of: au, sg, uk, test_land");
  });

  it("reorders a list, audited, and refuses a partial order", async () => {
    const c = await cookie();
    expect((await call("PUT", "/api/lists/regions/order", c, { ids: ["us", "au"] })).status).toBe(400);
    const res = await call("PUT", "/api/lists/regions/order", c, { ids: ["us", "uk", "sg", "au"] });
    expect(res.status).toBe(200);
    expect(activeRegions().map((r) => r.id)).toEqual(["us", "uk", "sg", "au"]);
    expect(parseRegions(["au", "us"])).toEqual(["us", "au"]);
    const a = await audit("region.reorder");
    expect(JSON.parse(a[0].detail)).toEqual({ before: ["au", "sg", "uk", "us"], after: ["us", "uk", "sg", "au"] });
  });

  it("keeps at least one active item", async () => {
    const c = await cookie();
    for (const id of ["au", "sg", "uk"]) expect((await call("PATCH", `/api/lists/regions/${id}`, c, { archived: true })).status).toBe(200);
    const last = await call("PATCH", "/api/lists/regions/us", c, { archived: true });
    expect(last.status).toBe(400);
    expect(((await last.json()) as { error: string }).error).toBe("last_active_item");
  });

  it("components: add, rename (id kept), archive keeps status and old names", async () => {
    const c = await cookie();
    const added = (await (await call("POST", "/api/lists/components", c, { label: "Gift cards" })).json()) as { item: { id: string } };
    expect(added.item.id).toBe("cmp_gift_cards");
    expect((await call("PATCH", "/api/lists/components/cmp_ordering", c, { label: "Ordering (app)" })).status).toBe(200);
    const row = await env.DB.prepare("SELECT name FROM components WHERE id = 'cmp_ordering'").first<{ name: string }>();
    expect(row?.name).toBe("Ordering (app)");

    await env.DB.prepare("UPDATE components SET status = 'partial_outage' WHERE id = 'cmp_gift_cards'").run();
    expect((await call("PATCH", "/api/lists/components/cmp_gift_cards", c, { archived: true })).status).toBe(200);
    const after = await env.DB.prepare("SELECT status, archived_at FROM components WHERE id = 'cmp_gift_cards'").first<{
      status: string;
      archived_at: string | null;
    }>();
    expect(after?.status).toBe("partial_outage");
    expect(after?.archived_at).toBeTruthy();

    // Not pickable any more, by web declare or by agents.
    await expect(parseComponentIds(e, ["cmp_gift_cards"], true)).rejects.toThrow("unknown component");
    // The refusal names what can be picked (#740): ids with names, archived left out.
    await expect(parseComponentIds(e, ["Payments"], true)).rejects.toThrow(/cmp_ordering = Ordering \(app\)/);
    await expect(parseComponentIds(e, ["Payments"], true)).rejects.not.toThrow(/cmp_gift_cards = /);
    expect(await parseComponentIds(e, ["cmp_gift_cards", "cmp_ordering"])).toEqual(["cmp_ordering"]);
    // Still listed (flagged) in the status payload, so old incidents name it.
    const status = (await (await call("GET", "/api/status", c)).json()) as {
      components: { id: string; name: string; archived_at: string | null }[];
    };
    expect(status.components.find((x) => x.id === "cmp_gift_cards")).toMatchObject({ name: "Gift cards" });
    expect(status.components.find((x) => x.id === "cmp_gift_cards")?.archived_at).toBeTruthy();

    expect((await audit("component.add")).map((a) => a.target_id)).toEqual(["cmp_gift_cards"]);
    expect((await audit("component.rename")).map((a) => a.target_id)).toEqual(["cmp_ordering"]);
    expect((await audit("component.archive")).map((a) => a.target_id)).toEqual(["cmp_gift_cards"]);
  });

  it("parallel adds of the same label give one 201 and 409s, never a 500 (#632)", async () => {
    const c = await cookie();
    for (const [kind, label] of [["regions", "Parallel Region"], ["components", "Parallel Component"]] as const) {
      const res = await Promise.all(Array.from({ length: 4 }, () => call("POST", `/api/lists/${kind}`, c, { label })));
      const codes = res.map((r) => r.status).sort();
      expect(codes.filter((x) => x === 201)).toHaveLength(1);
      expect(codes.filter((x) => x === 409)).toHaveLength(3);
    }
  });

  it("refuses a malformed body", async () => {
    const c = await cookie();
    expect((await call("PATCH", "/api/lists/regions/au", c, {})).status).toBe(400);
    expect((await call("PATCH", "/api/lists/regions/au", c, { archived: "yes" })).status).toBe(400);
    expect((await call("POST", "/api/lists/regions", c, { label: 7 })).status).toBe(400);
    expect((await call("GET", "/api/lists/teams", c)).status).toBe(404);
  });
});
