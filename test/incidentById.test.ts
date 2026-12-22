import { env, SELF } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";

// #154: an incident older than the status payload's recent window (latest 25
// real incidents) must still be loadable by id for its detail page.
const SECRET = "e2e-signing-secret";
const OLD = "inc_byid_old";
const NEWER = Array.from({ length: 26 }, (_, i) => `inc_byid_new_${i}`);

async function cookie() {
  const s = makeSession({ user_id: "U_BYID", team_id: "T_E2E", name: "ById" });
  return `${SESSION_COOKIE}=${await signSession(s, SECRET)}`;
}

function get(path: string, c: string | null) {
  return SELF.fetch(`https://example.com${path}`, { headers: c ? { Cookie: c } : {} });
}

describe("GET /api/incidents/:id", () => {
  beforeAll(async () => {
    const ins = "INSERT OR IGNORE INTO incidents (id, name, status, created_at, resolved_at) VALUES (?, ?, 'resolved', ?, ?)";
    await env.DB.prepare(ins).bind(OLD, "Old outage", "2000-01-01T00:00:00Z", "2000-01-01T01:00:00Z").run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO incident_updates (id, incident_id, status, body, created_at) VALUES ('upd_byid_old', ?, 'resolved', 'Fixed', '2000-01-01T01:00:00Z')",
    ).bind(OLD).run();
    for (const [i, id] of NEWER.entries()) {
      const t = `2099-01-01T00:${String(i).padStart(2, "0")}:00Z`;
      await env.DB.prepare(ins).bind(id, `Newer ${i}`, t, t).run();
    }
  });
  afterAll(async () => {
    await env.DB.prepare("DELETE FROM incident_updates WHERE id = 'upd_byid_old'").run();
    for (const id of [OLD, ...NEWER]) await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  });

  it("rejects a request without a session", async () => {
    expect((await get(`/api/incidents/${OLD}`, null)).status).toBe(401);
  });

  it("returns an incident that has fallen out of /api/status", async () => {
    const c = await cookie();
    const status = (await (await get("/api/status", c)).json()) as { incidents: { id: string }[] };
    expect(status.incidents.some((i) => i.id === OLD)).toBe(false);

    const res = await get(`/api/incidents/${OLD}`, c);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      incident: { id: string; name: string; status: string; updates: { body: string }[] };
      user_names: Record<string, string>;
    };
    expect(body.incident.id).toBe(OLD);
    expect(body.incident.name).toBe("Old outage");
    expect(body.incident.status).toBe("resolved");
    expect(body.incident.updates.map((u) => u.body)).toContain("Fixed");
    expect(body.user_names).toBeTypeOf("object");
  });

  it("returns 404 for an unknown id", async () => {
    expect((await get("/api/incidents/INC-does-not-exist", await cookie())).status).toBe(404);
  });
});
