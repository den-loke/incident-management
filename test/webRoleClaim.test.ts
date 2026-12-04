import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setRolesSlackClient } from "../src/roles/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

const SECRET = "e2e-signing-secret";

async function call(user: string, method: string, path: string, body?: unknown) {
  const session = makeSession({ user_id: user, team_id: "T_E2E", name: user });
  return SELF.fetch(`https://example.com${path}`, {
    method,
    headers: { "content-type": "application/json", Cookie: `${SESSION_COOKIE}=${await signSession(session, SECRET)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("claiming a role from the web", () => {
  const clean = async () => {
    for (const t of ["incident_roles", "incident_channels", "incident_updates", "incidents", "audit_log"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  };
  beforeEach(async () => {
    const fake = new FakeSlackClient(true);
    __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer(true) });
    __setRolesSlackClient(() => fake);
    await clean();
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setRolesSlackClient(undefined);
    await clean();
  });

  it("claims, takes over, rejects bad roles, unknown incidents and resolved incidents", async () => {
    const { incidentId } = (await (await call("U_ONE", "POST", "/api/incidents", { name: "Claim me" })).json()) as { incidentId: string };
    const path = `/api/incidents/${incidentId}/roles`;
    expect((await call("U_ONE", "POST", path, { role: "janitor" })).status).toBe(400);
    expect((await call("U_ONE", "POST", "/api/incidents/INC-NOPE/roles", { role: "engineering_lead" })).status).toBe(404);

    const first = await call("U_ONE", "POST", path, { role: "engineering_lead" });
    expect(((await first.json()) as { outcome: string }).outcome).toBe("claimed");
    const take = await call("U_TWO", "POST", path, { role: "engineering_lead" });
    expect(((await take.json()) as { outcome: string }).outcome).toBe("takeover");
    const row = await env.DB.prepare("SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = 'engineering_lead'")
      .bind(incidentId).first<{ slack_user_id: string }>();
    expect(row?.slack_user_id).toBe("U_TWO");
    const audit = await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'incident.role.claim' AND target_id = ? ORDER BY at")
      .bind(incidentId).all<{ actor: string }>();
    expect(audit.results.map((a) => a.actor)).toEqual(["web:U_ONE", "web:U_TWO"]);

    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    expect((await call("U_ONE", "POST", path, { role: "customer_support_lead" })).status).toBe(409);
  });
});
