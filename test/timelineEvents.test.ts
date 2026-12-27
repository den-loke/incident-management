import { env } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { postIncidentUpdate, __setDeclareSlackClient } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { __setRolesSlackClient, claimRole } from "../src/roles/service";
import { escalateToUser } from "../src/incidents/escalate";
import { setSeverity } from "../src/incidents/severity";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import type { Env } from "../src/env";

// Events that were missing from the timeline (#602): a lead taken for the first
// time and an escalation, from any path. Timeline only, marked kind = 'event'
// so they never pass for a person's update.
const E = env as unknown as Env;
const created: string[] = [];
let slack: FakeSlackClient;

const lines = async (id: string) =>
  (await env.DB.prepare("SELECT body, kind FROM incident_updates WHERE incident_id = ? ORDER BY created_at, rowid").bind(id).all<{ body: string; kind: string }>()).results;

beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setDeclareSlackClient(() => slack);
  __setDashboardSlackClient(() => slack);
  __setRolesSlackClient(() => slack);
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setDeclareSlackClient(undefined);
  __setDashboardSlackClient(undefined);
  __setRolesSlackClient(undefined);
});
afterAll(async () => {
  for (const id of created) {
    for (const t of ["incident_updates", "incident_roles", "incident_channels", "incident_messages"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
});

describe("timeline events (#602)", () => {
  it("records a lead taken for the first time and a hand-over, both as events, with no extra channel post", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Events: claims");
    created.push(incidentId);
    const posted = slack.posted.length;
    await claimRole(E, incidentId, channelId, "engineering_lead", "U0EVTFIRST1");
    await claimRole(E, incidentId, channelId, "engineering_lead", "U0EVTFIRST1"); // unchanged: no line
    await claimRole(E, incidentId, channelId, "engineering_lead", "U0EVTSECOND");
    const ev = (await lines(incidentId)).filter((l) => /Engineering Lead/.test(l.body));
    expect(ev).toEqual([
      { body: "Engineering Lead taken by <@U0EVTFIRST1>.", kind: "event" },
      { body: "Engineering Lead handed over from <@U0EVTFIRST1> to <@U0EVTSECOND>.", kind: "event" },
    ]);
    expect(slack.posted.slice(posted).some((m) => m.text.includes("taken by"))).toBe(false);
  });

  it("records an escalation, delivered or not", async () => {
    const { incidentId, channelId } = await declareIncident(E, "Events: escalation");
    created.push(incidentId);
    await escalateToUser(E, slack, { incidentId, channelId, from: "U0EVTFROM01", target: "U0EVTTARGET", reason: ".", via: "slash" });
    slack.postMessage = async () => { throw new Error("cannot_dm_bot"); };
    await escalateToUser(E, slack, { incidentId, channelId, from: "U0EVTFROM01", target: "U0EVTNODM01", reason: ".", via: "button" });
    const ev = (await lines(incidentId)).filter((l) => /escalate/.test(l.body));
    expect(ev).toEqual([
      { body: "<@U0EVTFROM01> escalated to <@U0EVTTARGET>.", kind: "event" },
      { body: "<@U0EVTFROM01> tried to escalate to <@U0EVTNODM01>, but the direct message couldn't be delivered.", kind: "event" },
    ]);
  });

  it("keeps posted updates as kind 'update' and system changes as 'event'", async () => {
    const { incidentId } = await declareIncident(E, "Events: kinds");
    created.push(incidentId);
    await postIncidentUpdate(E, incidentId, "Looking at the database");
    await setSeverity(E, incidentId, "sev1");
    const all = await lines(incidentId);
    expect(all.find((l) => l.body.includes("Looking at the database"))?.kind).toBe("update");
    expect(all.find((l) => l.body.startsWith("Severity set to"))?.kind).toBe("event");
  });
});
