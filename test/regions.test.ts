import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setDashboardSlackClient, dashboardBlocks, dashboardText } from "../src/incidents/dashboard";
import { __setStakeholderSlackClient, declareModalView, submitDeclareModal } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { parseRegions, readRegions, regionsLabel } from "../src/incidents/regions";
import { scheduleMaintenance } from "../src/maintenance/service";
import type { Env } from "../src/env";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";
const e = env as unknown as Env;

async function cookie() {
  return `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: TEAM, name: "Den" }), SECRET)}`;
}
function call(method: string, path: string, c: string | null, body?: unknown) {
  return SELF.fetch(`https://example.com${path}`, {
    method,
    headers: { "content-type": "application/json", ...(c ? { Cookie: c } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function regionsOf(id: string) {
  const r = await env.DB.prepare("SELECT regions FROM incidents WHERE id = ?").bind(id).first<{ regions: string }>();
  return readRegions(r?.regions);
}

describe("region helpers", () => {
  it("normalises input: known ids, any case, deduped, canonical order", () => {
    expect(parseRegions(["UK", "au", "au", "mars", 7])).toEqual(["au", "uk"]);
    expect(parseRegions("au")).toEqual([]);
    expect(parseRegions(undefined)).toEqual([]);
  });
  it("treats every region the same as none (all)", () => {
    expect(parseRegions(["au", "sg", "uk", "us"])).toEqual([]);
    expect(regionsLabel([])).toBe("All regions");
    expect(regionsLabel(["au", "uk"])).toBe("Australia, UK");
  });
  it("reads stored JSON defensively", () => {
    expect(readRegions('["us"]')).toEqual(["us"]);
    expect(readRegions("not json")).toEqual([]);
    expect(readRegions(null)).toEqual([]);
  });
});

describe("regions on incidents and maintenance", () => {
  beforeEach(() => {
    __setIncidentClientOverrides({ slack: () => new FakeSlackClient(true), summarizer: () => new FakeSummarizer(true) });
    __setDashboardSlackClient(() => new FakeSlackClient(false));
    __setStakeholderSlackClient(() => new FakeSlackClient(false));
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setDashboardSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    for (const t of ["incident_roles", "incident_updates", "incidents", "incident_channels", "maintenance_windows", "audit_log"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  it("web declare stores regions and audits them", async () => {
    const c = await cookie();
    const res = await call("POST", "/api/incidents", c, { name: "REG declare", regions: ["uk"] });
    expect(res.status).toBe(201);
    const { incidentId } = (await res.json()) as { incidentId: string };
    expect(await regionsOf(incidentId)).toEqual(["uk"]);
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'incident.declare' AND target_id = ?")
      .bind(incidentId)
      .first<{ detail: string }>();
    expect(JSON.parse(audit!.detail).regions).toEqual(["uk"]);
  });

  it("declare without regions means all regions", async () => {
    const c = await cookie();
    const res = await call("POST", "/api/incidents", c, { name: "REG all" });
    const { incidentId } = (await res.json()) as { incidentId: string };
    expect(await regionsOf(incidentId)).toEqual([]);
  });

  it("PUT /regions changes them, notes the timeline, and rejects unknown ids", async () => {
    const c = await cookie();
    const { incidentId } = (await (await call("POST", "/api/incidents", c, { name: "REG edit" })).json()) as {
      incidentId: string;
    };
    expect((await call("PUT", `/api/incidents/${incidentId}/regions`, null, { regions: ["au"] })).status).toBe(401);
    expect((await call("PUT", `/api/incidents/${incidentId}/regions`, c, { regions: ["mars"] })).status).toBe(400);
    expect((await call("PUT", `/api/incidents/${incidentId}/regions`, c, { regions: ["au", "sg"] })).status).toBe(200);
    expect(await regionsOf(incidentId)).toEqual(["au", "sg"]);
    const note = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE 'Affected regions%'")
      .bind(incidentId)
      .first<{ body: string }>();
    expect(note?.body).toBe("Affected regions set to Australia, Singapore.");
    expect((await call("PUT", "/api/incidents/INC-nope/regions", c, { regions: [] })).status).toBe(404);
  });

  it("/api/status returns parsed regions and the region list", async () => {
    const c = await cookie();
    await call("POST", "/api/incidents", c, { name: "REG status", regions: ["us"] });
    const body = (await (await call("GET", "/api/status", c)).json()) as {
      incidents: { name: string; regions: string[] }[];
      regions: { id: string }[];
    };
    expect(body.incidents.find((i) => i.name === "REG status")?.regions).toEqual(["us"]);
    expect(body.regions.map((r) => r.id)).toEqual(["au", "sg", "uk", "us"]);
  });

  it("maintenance windows keep their regions", async () => {
    const w = await scheduleMaintenance(e, {
      title: "REG mw",
      regions: ["sg"],
      starts_at: "2030-01-01T00:00:00Z",
      ends_at: "2030-01-01T01:00:00Z",
    });
    expect(w.regions).toEqual(["sg"]);
    const c = await cookie();
    const res = await call("POST", "/api/maintenance", c, {
      title: "REG mw api",
      regions: ["au"],
      starts_at: "2030-01-02T00:00:00Z",
      ends_at: "2030-01-02T01:00:00Z",
    });
    expect(((await res.json()) as { regions: string[] }).regions).toEqual(["au"]);
  });

  it("maintenance windows refuse unknown or malformed regions (#337)", async () => {
    const c = await cookie();
    for (const regions of [["mars"], "au", ["au", "xx"], [1]]) {
      const res = await call("POST", "/api/maintenance", c, {
        title: "REG mw bad",
        regions,
        starts_at: "2030-01-03T00:00:00Z",
        ends_at: "2030-01-03T01:00:00Z",
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_regions");
    }
    const ok = await call("POST", "/api/maintenance", c, {
      title: "REG mw upper",
      regions: ["AU"],
      starts_at: "2030-01-03T00:00:00Z",
      ends_at: "2030-01-03T01:00:00Z",
    });
    expect(ok.status).toBe(201);
  });

  it("the Slack dashboard shows the regions", () => {
    const s = {
      incidentId: "INC-1",
      name: "x",
      status: "investigating" as const,
      severity: "sev2" as const,
      routingPath: "internal" as const,
      holders: {},
      regions: ["au" as const],
    };
    expect(JSON.stringify(dashboardBlocks(s))).toContain("*Regions*\\nAustralia");
    expect(dashboardText({ ...s, regions: [] })).toContain("All regions");
  });

  it("the Slack declare modal offers regions and the submission stores them", async () => {
    expect(JSON.stringify(declareModalView())).toContain("Affected regions");
    await submitDeclareModal(e, {
      user: { id: "U1" },
      view: {
        callback_id: (declareModalView() as { callback_id: string }).callback_id,
        state: {
          values: {
            declare_name_block: { declare_name_input: { value: "REG modal" } },
            declare_regions_block: { declare_regions_select: { selected_options: [{ value: "us" }, { value: "uk" }] } },
          },
        },
      },
    });
    const row = await env.DB.prepare("SELECT id FROM incidents WHERE name = 'REG modal'").first<{ id: string }>();
    expect(await regionsOf(row!.id)).toEqual(["uk", "us"]);
  });
});

import { slackChannelUrl } from "../src/ui/statusPage";
describe("slackChannelUrl", () => {
  it("pins the install's team id so Slack opens the right workspace", () => {
    expect(slackChannelUrl({ SLACK_TEAM_ID: "T0BUESRDY68" }, "C123")).toBe(
      "https://app.slack.com/client/T0BUESRDY68/C123",
    );
  });
  it("falls back to app_redirect without a team id", () => {
    expect(slackChannelUrl({ SLACK_TEAM_ID: "" }, "C123")).toBe(
      "https://slack.com/app_redirect?channel=C123",
    );
  });
});
