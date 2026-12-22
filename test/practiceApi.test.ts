import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { __setPracticeSlackClient, practiceGate, PRACTICE_PERSONAS } from "../src/practice/api";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import type { Env } from "../src/env";

const TOKEN = "e2e-practice-token"; // matches vitest.config.ts binding
const BASE = "https://example.com/api/practice/incidents";

function call(path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) {
  const token = init.token === undefined ? TOKEN : init.token;
  return SELF.fetch(`${BASE}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

// Shared D1: only delete rows for incidents this file created.
const created: string[] = [];
async function declare(persona = "incident_commander", name = "Practice: checkout errors") {
  const res = await call("", { body: { persona, name, body: "Synthetic drill", severity: "sev2" } });
  expect(res.status).toBe(201);
  const out = (await res.json()) as { incidentId: string; channelId: string };
  created.push(out.incidentId);
  return out;
}

let channelSlack: FakeSlackClient;

describe("practice API (/api/practice)", () => {
  beforeEach(() => {
    __setIncidentClientOverrides({
      slack: () => new FakeSlackClient(true),
      summarizer: () => new FakeSummarizer(true),
    });
    __setJointResolveSlackClient(() => new FakeSlackClient(false));
    channelSlack = new FakeSlackClient(true);
    __setPracticeSlackClient(() => channelSlack);
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setJointResolveSlackClient(undefined);
    __setPracticeSlackClient(undefined);
    for (const id of created.splice(0)) {
      await env.DB.prepare(
        "DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)",
      ).bind(id).run();
      for (const t of ["postmortems", "incident_suggestions", "incident_roles", "incident_messages", "incident_resolution_requests", "incident_updates", "incident_channels"]) {
        await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
      }
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
    }
  });

  describe("gate", () => {
    const headers = new Headers({ authorization: `Bearer ${TOKEN}` });
    const base = env as unknown as Env;

    it("is disabled outside DEPLOYMENT_ENV=test, even with the right token", () => {
      for (const DEPLOYMENT_ENV of ["production", "", undefined, "TEST"]) {
        expect(practiceGate({ ...base, DEPLOYMENT_ENV }, headers)).toEqual({
          ok: false, status: 404, error: "practice_api_disabled",
        });
      }
    });

    it("is disabled when no token is configured", () => {
      expect(practiceGate({ ...base, PRACTICE_API_TOKEN: undefined }, headers)).toMatchObject({ ok: false, status: 404 });
      expect(practiceGate({ ...base, PRACTICE_API_TOKEN: "" }, headers)).toMatchObject({ ok: false, status: 404 });
    });

    it("accepts only the configured bearer token", () => {
      expect(practiceGate(base, headers)).toEqual({ ok: true });
      expect(practiceGate(base, new Headers())).toMatchObject({ ok: false, status: 401 });
      expect(practiceGate(base, new Headers({ authorization: `Bearer ${TOKEN}x` }))).toMatchObject({ ok: false, status: 401 });
      expect(practiceGate(base, new Headers({ authorization: TOKEN }))).toMatchObject({ ok: false, status: 401 });
    });
  });

  it("rejects missing or wrong tokens without echoing them", async () => {
    const missing = await call("", { body: { persona: "engineer", name: "x" }, token: null });
    expect(missing.status).toBe(401);
    const wrong = await call("", { body: { persona: "engineer", name: "x" }, token: "nope-secret" });
    expect(wrong.status).toBe(401);
    const text = await wrong.text();
    expect(text).not.toContain("nope-secret");
    expect(text).not.toContain(TOKEN);
  });

  it("rejects unknown or missing personas and lists the valid ones", async () => {
    for (const persona of [undefined, "ceo", "", 7]) {
      const res = await call("", { body: { persona, name: "x" } });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; personas: string[] };
      expect(body.error).toBe("invalid_persona");
      expect(body.personas).toEqual([...PRACTICE_PERSONAS]);
    }
  });

  it("declares an incident attributed to the persona", async () => {
    const { incidentId } = await declare("incident_commander");
    expect(incidentId).toMatch(/^INC-\d+$/);
    const audit = await env.DB.prepare("SELECT actor FROM audit_log WHERE target_id = ? AND action = 'incident.declare'")
      .bind(incidentId).first<{ actor: string }>();
    expect(audit?.actor).toBe("practice:incident_commander");
  });

  it("posts updates with the persona shown on the timeline, and blocks status=resolved", async () => {
    const { incidentId } = await declare();
    const res = await call(`/${incidentId}/updates`, { body: { persona: "engineer", body: "Rolled back deploy", status: "identified" } });
    expect(res.status).toBe(200);

    const detail = (await (await call(`/${incidentId}`)).json()) as {
      incident: { status: string; updates: { body: string }[] };
    };
    expect(detail.incident.status).toBe("identified");
    expect(detail.incident.updates.some((u) => u.body === "[practice:engineer] Rolled back deploy")).toBe(true);

    const bypass = await call(`/${incidentId}/updates`, { body: { persona: "engineer", body: "done", status: "resolved" } });
    expect(bypass.status).toBe(400);
    expect(((await bypass.json()) as { error: string }).error).toBe("use_resolve_flow");
  });

  it("posts channel messages as the persona, escaped, and records them in the transcript", async () => {
    const { incidentId, channelId } = await declare();
    const res = await call(`/${incidentId}/messages`, { body: { persona: "customer_success", text: "Told Acme <!channel> we're on it" } });
    expect(res.status).toBe(201);

    const posted = channelSlack.posted.find((p) => p.channel === channelId);
    expect(posted?.text).toBe("*[practice:customer_success]* Told Acme &lt;!channel&gt; we're on it");

    const { messages } = (await (await call(`/${incidentId}`)).json()) as {
      messages: { kind: string; slack_user_id: string; text: string }[];
    };
    expect(messages).toContainEqual(expect.objectContaining({
      kind: "human", slack_user_id: "practice:customer_success", text: "Told Acme <!channel> we're on it",
    }));
  });

  it("resolves only when a different persona confirms", async () => {
    const { incidentId } = await declare();
    const req = await call(`/${incidentId}/resolve`, { body: { persona: "engineer", body: "Fixed <!channel>" } });
    expect(req.status).toBe(200);
    const pending = (await req.json()) as { requested_by: string; note: string };
    expect(pending.requested_by).toBe("practice:engineer");
    expect(pending.note).toBe("Fixed &lt;!channel&gt;"); // escaped before it reaches the mrkdwn confirm card

    const same = await call(`/${incidentId}/resolve/confirm`, { body: { persona: "engineer" } });
    expect(same.status).toBe(409);

    const ok = await call(`/${incidentId}/resolve/confirm`, { body: { persona: "support" } });
    expect(ok.status).toBe(200);
    const row = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(incidentId).first<{ status: string }>();
    expect(row?.status).toBe("resolved");

    const actors = await env.DB.prepare("SELECT action, actor FROM audit_log WHERE target_id = ? ORDER BY at")
      .bind(incidentId).all<{ action: string; actor: string }>();
    expect(actors.results).toEqual(expect.arrayContaining([
      { action: "incident.resolve.request", actor: "practice:engineer" },
      { action: "incident.resolve.confirm", actor: "practice:support" },
    ]));
  });

  it("returns clear errors for unknown incidents, routes and methods", async () => {
    expect((await call("/INC-999999")).status).toBe(404);
    expect((await call("/INC-999999/updates", { body: { persona: "engineer", body: "x" } })).status).toBe(404);
    expect((await call("/INC-1/nope", { body: { persona: "engineer" } })).status).toBe(404);
    expect((await call("", { method: "GET" })).status).toBe(405);
    expect((await call("/resolve/confirm", { body: { persona: "support" } })).status).toBe(404);
  });
});
