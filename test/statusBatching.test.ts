import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadStatus } from "../src/ui/statusPage";
import { postIncidentUpdate } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { claimRole } from "../src/roles/service";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

// loadStatus fetches each kind of per-incident data in one query for all
// incidents (#252). Rows must still land on the right incident.
describe("loadStatus batching (#252)", () => {
  const ids: string[] = [];
  beforeEach(() => {
    const fake = new FakeSlackClient(false);
    __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
    __setRolesSlackClient(() => fake);
    __setStakeholderSlackClient(() => fake);
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setRolesSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    for (const id of ids.splice(0)) {
      for (const t of ["incident_updates", "incident_roles", "incident_channels", "incident_messages"]) {
        await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
      }
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });

  it("reports who declared each incident from the audit log (#270)", async () => {
    const a = await declareIncident(env as any, "Declarer A");
    const b = await declareIncident(env as any, "Declarer B");
    ids.push(a.incidentId, b.incidentId);
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id IN (?, ?)").bind(a.incidentId, b.incidentId).run();
    await env.DB.prepare(
      "INSERT INTO audit_log (id, actor, action, target_type, target_id) VALUES ('dc-a', 'web:U_DECL', 'incident.declare', 'incident', ?)",
    ).bind(a.incidentId).run();
    const data = await loadStatus(env as any, { user_id: "U1", team_id: "T1", name: "x", exp: 0 } as any);
    expect(data.incidents.find((i) => i.id === a.incidentId)!.declared_by).toBe("web:U_DECL");
    expect(data.incidents.find((i) => i.id === b.incidentId)!.declared_by).toBeNull();
    await env.DB.prepare("DELETE FROM audit_log WHERE id = 'dc-a'").run();
  });

  it("reports the severity each incident was declared at, not the live one (#447)", async () => {
    const a = await declareIncident(env as any, "Declared sev2, lowered", undefined, "sev2");
    const b = await declareIncident(env as any, "Declared with defaults");
    const c = await declareIncident(env as any, "No declare row");
    ids.push(a.incidentId, b.incidentId, c.incidentId);
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id IN (?, ?, ?)").bind(a.incidentId, b.incidentId, c.incidentId).run();
    await env.DB.prepare(
      "INSERT INTO audit_log (id, actor, action, target_type, target_id, detail) VALUES ('ds-a', 'web:U1', 'incident.declare', 'incident', ?, ?)",
    ).bind(a.incidentId, JSON.stringify({ severity: "sev2" })).run();
    await env.DB.prepare(
      "INSERT INTO audit_log (id, actor, action, target_type, target_id, detail) VALUES ('ds-b', 'slack:U2', 'incident.declare', 'incident', ?, ?)",
    ).bind(b.incidentId, JSON.stringify({ via: "message" })).run();
    // Someone lowers A to SEV3 later.
    await env.DB.prepare("UPDATE incidents SET severity = 'sev3' WHERE id = ?").bind(a.incidentId).run();

    const data = await loadStatus(env as any, { user_id: "U1", team_id: "T1", name: "x", exp: 0 } as any);
    const va = data.incidents.find((i) => i.id === a.incidentId)!;
    expect(va.severity).toBe("sev3");
    expect(va.declared_severity).toBe("sev2");
    // No severity chosen at declare → the SEV2 default.
    expect(data.incidents.find((i) => i.id === b.incidentId)!.declared_severity).toBe("sev2");
    // No declare row → unknown, so the page leaves "as SEVn" out.
    expect(data.incidents.find((i) => i.id === c.incidentId)!.declared_severity).toBeNull();
    await env.DB.prepare("DELETE FROM audit_log WHERE id IN ('ds-a', 'ds-b')").run();
  });

  it("keeps each incident's updates, roles and channel to itself", async () => {
    const a = await declareIncident(env as any, "Batch A");
    const b = await declareIncident(env as any, "Batch B");
    ids.push(a.incidentId, b.incidentId);
    await postIncidentUpdate(env as any, a.incidentId, "only on A", "identified");
    await postIncidentUpdate(env as any, b.incidentId, "only on B");
    await claimRole(env as any, a.incidentId, a.channelId, "engineering_lead", "U_BATCH_A");

    const data = await loadStatus(env as any, { user_id: "U1", team_id: "T1", name: "x", exp: 0 } as any);
    const va = data.incidents.find((i) => i.id === a.incidentId)!;
    const vb = data.incidents.find((i) => i.id === b.incidentId)!;
    expect(va.updates.map((u) => u.body)).toContain("only on A");
    expect(va.updates.map((u) => u.body)).not.toContain("only on B");
    expect(vb.updates.map((u) => u.body)).toContain("only on B");
    expect(vb.updates.map((u) => u.body)).not.toContain("only on A");
    expect(va.roles.map((r) => r.slack_user_id)).toEqual(["U_BATCH_A"]);
    expect(vb.roles).toEqual([]);
    expect(va.channel).toBe(a.channelId);
    expect(vb.channel).toBe(b.channelId);
    expect(va.pending_resolution).toBeNull();
  });
});
