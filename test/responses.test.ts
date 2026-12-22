// Two responses (#366): Full response / Support-led, derived from the routing
// path and the severity. SEV1 and SEV2 always get a Full response.
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { declareIncident } from "../src/incidents/commands";
import { parseRoute, routeMeaning, setRoutingPath } from "../src/incidents/routing";
import { responseChangeNotice, setSeverity } from "../src/incidents/severity";
import { changeResponseOptions, dashboardBlocks } from "../src/incidents/dashboard";
import { rolesFor } from "../src/roles/service";
import { RoleStore } from "../src/roles/store";
import { partnerOpensAs } from "../src/oncall/notifier";
import { D1Db } from "../src/status/d1";
import { responseFor, responseLabel, ROUTING_PATHS, INCIDENT_SEVERITIES } from "../src/status/types";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";

const BOTH = ["engineering_lead", "customer_support_lead"];
const SUPPORT = ["customer_support_lead"];

describe("rolesFor across path × severity (#366)", () => {
  it("internal is always both roles; partner and minor are Support only at SEV3, both at SEV1/SEV2", () => {
    const want: Record<string, Record<string, string[]>> = {
      internal: { sev1: BOTH, sev2: BOTH, sev3: BOTH, sev4: BOTH },
      external: { sev1: BOTH, sev2: BOTH, sev3: SUPPORT, sev4: SUPPORT },
      support: { sev1: BOTH, sev2: BOTH, sev3: SUPPORT, sev4: SUPPORT },
    };
    for (const p of ROUTING_PATHS) {
      for (const s of INCIDENT_SEVERITIES) {
        expect([...rolesFor(p, s)], `${p} ${s}`).toEqual(want[p][s]);
        expect(responseFor(p, s)).toBe(want[p][s].length === 2 ? "full" : "support_led");
      }
    }
  });

  it("labels say the response and keep the reason", () => {
    expect(responseLabel("external", "sev2")).toBe("Full response · Partner outage");
    expect(responseLabel("external", "sev3")).toBe("Support-led · Partner outage");
    expect(responseLabel("support", "sev3")).toBe("Support-led · Minor");
    expect(responseLabel("internal", "sev3")).toBe("Full response");
    expect(routeMeaning("support", "sev3")).toBe("Support-led: Support Lead only, nobody paged.");
    expect(routeMeaning("external", "sev1")).toBe("Full response: Engineering Lead and Support Lead.");
  });

  it("parses the response names and reasons as route aliases", () => {
    expect(parseRoute("full")).toBe("internal");
    expect(parseRoute("Full response")).toBe("internal");
    expect(parseRoute("partner")).toBe("external");
    expect(parseRoute("minor")).toBe("support");
    expect(parseRoute("support-led")).toBe("support");
    expect(parseRoute("external")).toBe("external");
    expect(parseRoute("nonsense")).toBeNull();
  });

  it("the board shows the response, and only offers Support-led at SEV3", () => {
    const base = { incidentId: "INC-1", name: "x", status: "investigating" as const, holders: {} };
    const sev2Partner = JSON.stringify(dashboardBlocks({ ...base, severity: "sev2", routingPath: "external" }));
    expect(sev2Partner).toContain("*Response*\\nFull response · Partner outage");
    expect(sev2Partner).toContain("Take Engineering Lead");
    expect(sev2Partner).not.toContain("*Route*");
    expect(changeResponseOptions({ severity: "sev1", routingPath: "internal" })).toEqual([]);
    expect(JSON.stringify(changeResponseOptions({ severity: "sev3", routingPath: "internal" }))).toContain("Switch to Support-led");
  });

  it("the severity notice says why a Support-led incident became a Full response", () => {
    const up = responseChangeNotice("external", "sev3", "sev2");
    expect(up).toContain("Full response · Partner outage");
    expect(up).toContain("SEV2 needs an Engineering Lead, even for a partner outage: we may need workarounds.");
    expect(responseChangeNotice("internal", "sev3", "sev1")).toBeNull();
    expect(responseChangeNotice("external", "sev2", "sev1")).toBeNull();
    expect(responseChangeNotice("support", "sev2", "sev3")).toContain("Back to *Support-led · Minor*");
  });

  it("partner alert notices say how Create incident will open it", () => {
    expect(partnerOpensAs("sev2")).toBe("Create incident opens it as Full response · Partner outage: SEV2 needs an Engineering Lead.");
    expect(partnerOpensAs("sev1")).toContain("Full response · Partner outage");
    expect(partnerOpensAs("sev3")).toBe("Create incident opens it as Support-led · Partner outage, nobody paged.");
    expect(partnerOpensAs(null)).toContain("Support-led");
    // A customer's Zendesk ticket opens on the support path (#498).
    expect(partnerOpensAs("sev3", "support")).toBe("Create incident opens it as Support-led · Minor, nobody paged.");
    expect(partnerOpensAs("sev2", "support")).toContain("Full response · Minor");
  });
});

describe("Full response at SEV1/SEV2 (#366)", () => {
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
  const declare = async (severity: "sev1" | "sev2" | "sev3", path: "internal" | "external" | "support") => {
    const r = await declareIncident(env as any, "Partner checkout outage", undefined, severity, path);
    created.push(r.incidentId);
    return r.incidentId;
  };
  const routeOf = async (id: string) =>
    (await env.DB.prepare("SELECT routing_path FROM incidents WHERE id = ?").bind(id).first<{ routing_path: string }>())?.routing_path;

  it("refuses Support-led at SEV1/SEV2 and allows it at SEV3", async () => {
    const id = await declare("sev2", "internal");
    expect(await setRoutingPath(env as any, id, "support")).toBe("full_required");
    expect(await setRoutingPath(env as any, id, "external")).toBe("full_required");
    expect(await routeOf(id)).toBe("internal");
    await setSeverity(env as any, id, "sev3");
    expect(await setRoutingPath(env as any, id, "external")).toBe("changed");
  });

  it("the web API refuses Support-led at SEV2 with the reason", async () => {
    const id = await declare("sev2", "internal");
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: "T_E2E", name: "Den" }), "e2e-signing-secret")}`;
    const res = await SELF.fetch(`https://x/api/incidents/${id}/routing`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ routing_path: "support" }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toBe("SEV1 and SEV2 always get a Full response.");
  });

  it("a partner outage raised to SEV2 keeps its reason and gains an Engineering Lead", async () => {
    const id = await declare("sev3", "external");
    expect(await setSeverity(env as any, id, "sev2")).toBe("changed");
    expect(await routeOf(id)).toBe("external");
    const inc = await env.DB.prepare("SELECT routing_path, severity FROM incidents WHERE id = ?").bind(id).first<any>();
    expect(rolesFor(inc.routing_path, inc.severity)).toContain("engineering_lead");
  });

  it("back to SEV3 stays Full while an Engineering Lead is engaged, and goes back when nobody is", async () => {
    const engaged = await declare("sev2", "external");
    await new RoleStore(new D1Db(env.DB)).assign(engaged, "engineering_lead", "U0ENGINEER1");
    await setSeverity(env as any, engaged, "sev3");
    expect(await routeOf(engaged)).toBe("internal");

    const idle = await declare("sev2", "external");
    await setSeverity(env as any, idle, "sev3");
    expect(await routeOf(idle)).toBe("external");
  });
});

describe("incidentPathForAlert (#498)", () => {
  it("keeps internal and partner routes, sends customer tickets to the support path", async () => {
    const { incidentPathForAlert } = await import("../src/oncall/alerts");
    expect(incidentPathForAlert({ route: "internal", source: "zendesk" })).toBe("internal");
    expect(incidentPathForAlert({ route: "external", source: "partner" })).toBe("external");
    expect(incidentPathForAlert({ route: "external", source: "http" })).toBe("external");
    expect(incidentPathForAlert({ route: "external", source: "zendesk" })).toBe("support");
  });
});
