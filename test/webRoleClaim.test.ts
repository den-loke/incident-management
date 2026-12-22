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
  let fake: FakeSlackClient;
  beforeEach(async () => {
    fake = new FakeSlackClient(true);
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

  it("invites whoever claims or takes over a role on the web to the incident channel (#481)", async () => {
    const { incidentId } = (await (await call("U_ONE", "POST", "/api/incidents", { name: "Invite me" })).json()) as { incidentId: string };
    const chan = await env.DB.prepare("SELECT channel FROM incident_channels WHERE incident_id = ?")
      .bind(incidentId).first<{ channel: string }>();
    expect(chan?.channel).toBeTruthy();
    const path = `/api/incidents/${incidentId}/roles`;
    fake.invited.length = 0;

    await call("U_TWO", "POST", path, { role: "engineering_lead" });
    expect(fake.invited).toEqual([{ channel: chan!.channel, userIds: ["U_TWO"] }]);
    await call("U_THREE", "POST", path, { role: "engineering_lead" });
    expect(fake.invited.at(-1)).toEqual({ channel: chan!.channel, userIds: ["U_THREE"] });

    // A repeat click by the current holder changes nothing, so no invite either.
    const before = fake.invited.length;
    expect(((await (await call("U_THREE", "POST", path, { role: "engineering_lead" })).json()) as { outcome: string }).outcome).toBe("unchanged");
    expect(fake.invited.length).toBe(before);

    // A resolved incident refuses the claim and invites nobody.
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    expect((await call("U_ONE", "POST", path, { role: "customer_support_lead" })).status).toBe(409);
    expect(fake.invited.length).toBe(before);
  });
});
