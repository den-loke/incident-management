import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { D1Db } from "../src/status/d1";
import { buildPostIncidentFlow } from "../src/postmortem/postIncidentFlow";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";

async function incident(id: string, status: string, isDrill = 0) {
  await env.DB.prepare(
    "INSERT INTO incidents (id, name, status, severity, routing_path, created_at, is_drill) VALUES (?, ?, ?, 'sev2', 'internal', ?, ?)",
  ).bind(id, `PIF ${id}`, status, "2026-09-01T00:00:00.000Z", isDrill).run();
}
async function postmortem(id: string, incidentId: string, status: string, summary = "What happened") {
  await env.DB.prepare("INSERT INTO postmortems (id, incident_id, status, summary) VALUES (?, ?, ?, ?)").bind(id, incidentId, status, summary).run();
}
async function item(id: string, pmId: string, done: number, jira: string | null) {
  await env.DB.prepare(
    "INSERT INTO postmortem_action_items (id, postmortem_id, description, done, jira_key) VALUES (?, ?, 'x', ?, ?)",
  ).bind(id, pmId, done, jira).run();
}

async function clean() {
  await env.DB.prepare("DELETE FROM postmortem_action_items WHERE id LIKE 'PIFI-%'").run();
  await env.DB.prepare("DELETE FROM postmortems WHERE id LIKE 'PIFPM-%'").run();
  await env.DB.prepare("DELETE FROM incidents WHERE id LIKE 'PIF-%'").run();
}

function stateOf(flow: Awaited<ReturnType<typeof buildPostIncidentFlow>>, key: string) {
  return flow.items.find((i) => i.key === key)!.state;
}

describe("post-incident flow (derived checklist)", () => {
  afterEach(clean);

  it("open incident with no post-mortem: only resolved pending, nothing done", async () => {
    await incident("PIF-1", "investigating");
    const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-1", "investigating");
    expect(stateOf(flow, "resolved")).toBe("pending");
    expect(stateOf(flow, "drafted")).toBe("pending");
    expect(flow.complete).toBe(false);
  });

  it("resolved + drafted with an unfiled action item: filed step pending", async () => {
    await incident("PIF-2", "resolved");
    await postmortem("PIFPM-2", "PIF-2", "draft");
    await item("PIFI-2", "PIFPM-2", 0, null);
    const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-2", "resolved");
    expect(stateOf(flow, "resolved")).toBe("done");
    expect(stateOf(flow, "drafted")).toBe("done");
    expect(stateOf(flow, "action_items")).toBe("done");
    expect(stateOf(flow, "filed")).toBe("pending"); // no jira_key
    expect(stateOf(flow, "published")).toBe("pending");
    expect(flow.complete).toBe(false);
  });

  it("an empty draft doesn't count as drafted (#725)", async () => {
    await incident("PIF-725", "resolved");
    await postmortem("PIFPM-725", "PIF-725", "draft", " \u200B ");
    const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-725", "resolved");
    expect(stateOf(flow, "drafted")).toBe("pending");
    expect(flow.items.find((i) => i.key === "drafted")!.detail).toContain("empty");
  });

  it("resolved + published + all items filed: complete", async () => {
    await incident("PIF-3", "resolved");
    await postmortem("PIFPM-3", "PIF-3", "published");
    await item("PIFI-3", "PIFPM-3", 1, "INC-9");
    const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-3", "resolved");
    expect(stateOf(flow, "filed")).toBe("done");
    expect(stateOf(flow, "published")).toBe("done");
    expect(flow.complete).toBe(true);
  });

  it("resolved + published with NO action items: filed is n/a → done, complete", async () => {
    await incident("PIF-4", "resolved");
    await postmortem("PIFPM-4", "PIF-4", "published");
    const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-4", "resolved");
    expect(stateOf(flow, "action_items")).toBe("pending"); // none captured
    expect(stateOf(flow, "filed")).toBe("done"); // n/a counts as done
    // action_items step pending → not complete
    expect(flow.complete).toBe(false);
  });

  it("drill, published, items never exported: filing is n/a and the flow completes (#344)", async () => {
    await incident("PIF-6", "resolved", 1);
    await postmortem("PIFPM-6", "PIF-6", "published");
    await item("PIFI-6a", "PIFPM-6", 0, null);
    await item("PIFI-6b", "PIFPM-6", 0, null);
    const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-6", "resolved");
    const filed = flow.items.find((i) => i.key === "filed")!;
    expect(filed.state).toBe("done");
    expect(filed.detail).toMatch(/drill/i);
    expect(filed.detail).not.toMatch(/files on publish/);
    expect(flow.complete).toBe(true);
  });

  it("real incident, no tracker connected: filing is n/a and the flow completes (#344)", async () => {
    await incident("PIF-7", "resolved");
    await postmortem("PIFPM-7", "PIF-7", "published");
    await item("PIFI-7", "PIFPM-7", 0, null);
    const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-7", "resolved", { trackerConfigured: false });
    const filed = flow.items.find((i) => i.key === "filed")!;
    expect(filed.state).toBe("done");
    expect(filed.detail).toMatch(/no tracker/i);
    expect(flow.complete).toBe(true);
  });

  it("real incident, tracker connected, published but an item not exported: pending, without 'files on publish' (#344)", async () => {
    await incident("PIF-8", "resolved");
    await postmortem("PIFPM-8", "PIF-8", "published");
    await item("PIFI-8", "PIFPM-8", 0, null);
    const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-8", "resolved", { trackerConfigured: true });
    const filed = flow.items.find((i) => i.key === "filed")!;
    expect(filed.state).toBe("pending");
    expect(filed.detail).not.toMatch(/files on publish/);
    expect(flow.complete).toBe(false);
  });

  it("route: no tracker in the test env, so a published post-mortem with unfiled items is complete (#344)", async () => {
    await incident("PIF-9", "resolved");
    await postmortem("PIFPM-9", "PIF-9", "published");
    await item("PIFI-9", "PIFPM-9", 0, null);
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: TEAM, name: "Den" }), SECRET)}`;
    const res = await SELF.fetch("https://x/api/incidents/PIF-9/post-incident-flow", { headers: { Cookie: cookie } });
    const body = (await res.json()) as { complete: boolean; items: { key: string; state: string }[] };
    expect(body.items.find((i) => i.key === "filed")!.state).toBe("done");
    expect(body.complete).toBe(true);
  });

  it("route: 401 unauth, 404 unknown, 200 shape", async () => {
    await incident("PIF-5", "resolved");
    await postmortem("PIFPM-5", "PIF-5", "draft");
    expect((await SELF.fetch("https://x/api/incidents/PIF-5/post-incident-flow")).status).toBe(401);
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: TEAM, name: "Den" }), SECRET)}`;
    const miss = await SELF.fetch("https://x/api/incidents/PIF-nope/post-incident-flow", { headers: { Cookie: cookie } });
    expect(miss.status).toBe(404);
    const res = await SELF.fetch("https://x/api/incidents/PIF-5/post-incident-flow", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; complete: boolean };
    expect(body.items.length).toBe(5);
  });
  it("the resolved step says who signed off when the confirmed request is on record (#378)", async () => {
    await incident("PIF-SO", "resolved");
    await env.DB.prepare(
      "INSERT INTO incident_resolution_requests (incident_id, requested_by, confirmed_by, confirmed_at) VALUES ('PIF-SO', 'U0PIFREQ', 'web:U0PIFOK', '2026-09-01T01:00:00.000Z')",
    ).run();
    await env.DB.prepare("INSERT INTO slack_users (slack_user_id, display_name) VALUES ('U0PIFREQ', 'Eng Person')").run();
    try {
      const flow = await buildPostIncidentFlow(new D1Db(env.DB), "PIF-SO", "resolved");
      expect(flow.items.find((i) => i.key === "resolved")!.detail).toBe(
        "Resolved via the two-person sign-off: requested by Eng Person, confirmed by U0PIFOK.",
      );
    } finally {
      await env.DB.prepare("DELETE FROM incident_resolution_requests WHERE incident_id = 'PIF-SO'").run();
      await env.DB.prepare("DELETE FROM slack_users WHERE slack_user_id = 'U0PIFREQ'").run();
    }
  });
});
