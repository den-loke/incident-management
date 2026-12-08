// Incident field writes have one owner (src/incidents/store.ts): every change to
// severity, route, regions or components is a compare-and-swap that refuses a
// resolved incident and only records a timeline entry / channel notice when it
// actually landed. These pin the two bugs found in the 2026-12-08 architecture
// review: regions had no swap or resolved guard, and components logged a change
// that a resolve in between had refused.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { declareIncident } from "../src/incidents/commands";
import { setIncidentRegions } from "../src/regions";
import { setIncidentComponents } from "../src/incidentComponents";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { D1Db } from "../src/status/d1";

describe("incident field writes (one owner, compare-and-swap)", () => {
  const created: string[] = [];
  let slack: FakeSlackClient;
  async function declare(name: string) {
    const r = await declareIncident(env as any, name);
    created.push(r.incidentId);
    return r;
  }
  async function markResolved(id: string) {
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(id).run();
  }

  beforeEach(() => {
    slack = new FakeSlackClient(false);
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setJointResolveSlackClient(() => slack);
    __setDashboardSlackClient(() => slack);
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setJointResolveSlackClient(undefined);
    __setDashboardSlackClient(undefined);
    for (const id of created.splice(0)) {
      await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });

  it("regions: a resolved incident's regions are not rewritten", async () => {
    const { incidentId } = await declare("FieldRaces regions resolved");
    await markResolved(incidentId);
    const outcome = await setIncidentRegions(env as any, incidentId, ["au"]);
    expect(outcome).toBe("resolved");
    const row = await new D1Db(env.DB).get<{ regions: string }>("SELECT regions FROM incidents WHERE id = ?", [incidentId]);
    expect(JSON.parse(row!.regions)).toEqual([]);
    const entries = await new D1Db(env.DB).all("SELECT 1 FROM incident_updates WHERE incident_id = ? AND body LIKE 'Affected regions%'", [incidentId]);
    expect(entries.length).toBe(0);
  });

  it("regions: concurrent changes each announce from the value they replaced", async () => {
    const { incidentId } = await declare("FieldRaces regions race");
    const outcomes = await Promise.all([
      setIncidentRegions(env as any, incidentId, ["au"]),
      setIncidentRegions(env as any, incidentId, ["uk"]),
      setIncidentRegions(env as any, incidentId, ["us"]),
    ]);
    const notices = slack.posted.map((p) => p.text).filter((t) => t.includes("Affected regions changed"));
    expect(notices.length).toBe(outcomes.filter((o) => o === "changed").length);
    // No two notices may claim to change from the same starting value: that is
    // the lost update (both read "All regions", both announce, one is gone).
    const froms = notices.map((t) => /from \*([^*]+)\*/.exec(t)![1]);
    expect(new Set(froms).size).toBe(froms.length);
    const row = await new D1Db(env.DB).get<{ regions: string }>("SELECT regions FROM incidents WHERE id = ?", [incidentId]);
    const last = notices[notices.length - 1];
    const labels: Record<string, string> = { au: "Australia", uk: "UK", us: "USA" };
    expect(last).toContain(`to *${labels[JSON.parse(row!.regions)[0]]}*`);
  });

  it("components: concurrent changes record exactly the changes that landed", async () => {
    const { incidentId } = await declare("FieldRaces components race");
    const ids = (await new D1Db(env.DB).all<{ id: string }>("SELECT id FROM components ORDER BY name LIMIT 2")).map((c) => c.id);
    expect(ids.length).toBe(2);
    const outcomes = await Promise.all([
      setIncidentComponents(env as any, incidentId, [ids[0]], "agent-a"),
      setIncidentComponents(env as any, incidentId, [ids[1]], "agent-b"),
    ]);
    const notices = slack.posted.map((p) => p.text).filter((t) => t.includes("Affected components changed"));
    const froms = notices.map((t) => /from \*([^*]+)\*/.exec(t)![1]);
    expect(new Set(froms).size).toBe(froms.length);
    const entries = await new D1Db(env.DB).all("SELECT 1 FROM incident_updates WHERE incident_id = ? AND body LIKE 'Affected components%'", [incidentId]);
    expect(entries.length).toBe(outcomes.filter((o) => o === "changed").length);
  });

  it("components: a resolved incident is refused with no timeline entry", async () => {
    const { incidentId } = await declare("FieldRaces components resolved");
    const id = (await new D1Db(env.DB).get<{ id: string }>("SELECT id FROM components ORDER BY name LIMIT 1"))!.id;
    await markResolved(incidentId);
    expect(await setIncidentComponents(env as any, incidentId, [id])).toBe("resolved");
    const entries = await new D1Db(env.DB).all("SELECT 1 FROM incident_updates WHERE incident_id = ? AND body LIKE 'Affected components%'", [incidentId]);
    expect(entries.length).toBe(0);
  });
});
