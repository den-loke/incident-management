// Support-only route (#202): minor incidents that are ours but need no Engineering.
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { declareIncident } from "../src/incidents/commands";
import { setRoutingPath } from "../src/incidents/routing";
import { rolesFor } from "../src/roles/service";
import { ruleClassify } from "../src/incidents/intent";
import { dashboardBlocks } from "../src/incidents/dashboard";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";

const TEAM = "T_E2E";
const SECRET = "e2e-signing-secret";
const cookie = async () =>
  `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: TEAM, name: "Den" }), SECRET)}`;

const routeOf = async (id: string) =>
  (await env.DB.prepare("SELECT routing_path FROM incidents WHERE id = ?").bind(id).first<{ routing_path: string }>())?.routing_path;

describe("support-only route (#202)", () => {
  const created: string[] = [];
  beforeEach(() => {
    __setIncidentClientOverrides({ slack: () => new FakeSlackClient(false), summarizer: () => new FakeSummarizer() });
    __setJointResolveSlackClient(() => new FakeSlackClient(false));
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setJointResolveSlackClient(undefined);
    for (const id of created.splice(0)) {
      for (const t of ["incident_updates", "incident_roles", "incident_messages", "incident_channels"]) {
        await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
      }
      await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });
  const declare = async (name: string, path?: "internal" | "external" | "support") => {
    const r = await declareIncident(env as any, name, undefined, "sev3", path);
    created.push(r.incidentId);
    return r.incidentId;
  };

  it("can be chosen at declare and has only a Customer Support Lead", async () => {
    const id = await declare("Receipt footer typo", "support");
    expect(await routeOf(id)).toBe("support");
    expect(rolesFor("support", "sev3")).toEqual(["customer_support_lead"]);
  });

  it("releases the Engineering Lead on a switch to Support-led, and only notes it when there was one (#715)", async () => {
    const lead = (id: string) =>
      env.DB.prepare("SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'engineering_lead'").bind(id).first();
    const notes = async (id: string) =>
      (await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE 'Engineering Lead released%'").bind(id).all<{ body: string }>()).results ?? [];
    const withLead = await declare("Lead released on switch");
    await env.DB.prepare("INSERT INTO incident_roles (incident_id, role, slack_user_id) VALUES (?, 'engineering_lead', 'U0ENG0001')").bind(withLead).run();
    await env.DB.prepare("INSERT INTO incident_roles (incident_id, role, slack_user_id) VALUES (?, 'customer_support_lead', 'U0SUP0001')").bind(withLead).run();
    expect(await setRoutingPath(env as any, withLead, "support", "U0SUPPORT1")).toBe("changed");
    expect(await lead(withLead)).toBeNull();
    expect((await notes(withLead)).map((n) => n.body)).toEqual(["Engineering Lead released: <@U0ENG0001>."]);
    const csl = await env.DB.prepare("SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'customer_support_lead'").bind(withLead).first();
    expect(csl).toBeTruthy();
    // Switching back to Full does not bring the lead back; the role can be claimed again.
    expect(await setRoutingPath(env as any, withLead, "internal")).toBe("changed");
    expect(await lead(withLead)).toBeNull();

    const noLead = await declare("No lead to release");
    expect(await setRoutingPath(env as any, noLead, "support")).toBe("changed");
    expect(await notes(noLead)).toEqual([]);
  });

  it("switches mid-incident, notes the timeline, and switches back", async () => {
    const id = await declare("Minor venue issue");
    expect(await setRoutingPath(env as any, id, "support", "U0SUPPORT1")).toBe("changed");
    expect(await routeOf(id)).toBe("support");
    expect(await setRoutingPath(env as any, id, "support")).toBe("unchanged");
    const note = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE 'Response set%'")
      .bind(id)
      .first<{ body: string }>();
    expect(note?.body).toContain("Support-led · Minor");
    expect(await setRoutingPath(env as any, id, "internal")).toBe("changed");
    expect(await routeOf(id)).toBe("internal");
  });

  it("won't change a resolved incident's route", async () => {
    const id = await declare("Done already");
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(id).run();
    expect(await setRoutingPath(env as any, id, "support")).toBe("resolved");
  });

  it("PUT /api/incidents/:id/routing validates and switches", async () => {
    const id = await declare("Web switch");
    const c = await cookie();
    const put = (b: unknown) =>
      SELF.fetch(`https://example.com/api/incidents/${id}/routing`, {
        method: "PUT",
        headers: { cookie: c, "content-type": "application/json" },
        body: JSON.stringify(b),
      });
    expect((await put({ routing_path: "nope" })).status).toBe(400);
    expect((await put({ routing_path: "support" })).status).toBe(200);
    expect(await routeOf(id)).toBe("support");
    const nf = await SELF.fetch("https://example.com/api/incidents/INC-999999/routing", {
      method: "PUT",
      headers: { cookie: c, "content-type": "application/json" },
      body: JSON.stringify({ routing_path: "support" }),
    });
    expect(nf.status).toBe(404);
  });

  it("the keyword fallback understands 'support only' and 'needs engineering'", () => {
    expect(ruleClassify("<@U_BOT> this is support only")).toMatchObject({ action: "route", routing_path: "support" });
    expect(ruleClassify("<@U_BOT> no engineering needed, support has it")).toMatchObject({ action: "route", routing_path: "support" });
    expect(ruleClassify("<@U_BOT> this needs engineering after all")).toMatchObject({ action: "route", routing_path: "internal" });
  });

  it("the dashboard shows the route and offers the switch", () => {
    const base = { incidentId: "INC-1", name: "x", status: "investigating" as const, severity: "sev3" as const, holders: {} };
    const internal = JSON.stringify(dashboardBlocks({ ...base, routingPath: "internal" }));
    expect(internal).toContain("Switch to Support-led");
    expect(internal).toContain("*Response*\\nFull response");
    expect(internal).toContain("inc_route:support");
    const support = JSON.stringify(dashboardBlocks({ ...base, routingPath: "support" }));
    expect(support).toContain("Switch to Full response");
    expect(support).toContain("Support-led · Minor");
    expect(support).not.toContain("Take Engineering Lead");
  });
});
