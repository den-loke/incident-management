// Web request bodies go through one validator (src/http/validate.ts): a field
// of the wrong type is refused with a 400, never quietly dropped or coerced.
// Each case below used to succeed and change (or lose) data.
import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setRequestsSlackClient } from "../src/requests/api";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { __setUsergroupClient } from "../src/teams/service";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { D1Db } from "../src/status/d1";

const RESP = "UWEBVALID01";
const PREFIX = "WEBVALID ";

async function cookie() {
  return `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1WEBVAL", team_id: "T_E2E", name: "Val" }), "e2e-signing-secret")}`;
}
async function call(method: string, path: string, body?: unknown) {
  const res = await SELF.fetch(`https://example.com${path}`, {
    method,
    headers: { "content-type": "application/json", Cookie: await cookie() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const created: string[] = [];
async function clean() {
  for (const id of created.splice(0)) {
    await env.DB.prepare("DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)").bind(id).run();
    for (const t of ["postmortems", "incident_updates", "incident_roles", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE responder = ?").bind(RESP).run();
  await env.DB.prepare("DELETE FROM oncall_responders WHERE id = ?").bind(RESP).run();
  await env.DB.prepare("DELETE FROM maintenance_windows WHERE title LIKE ?").bind(`${PREFIX}%`).run();
  await env.DB.prepare("DELETE FROM feature_request_votes WHERE request_id IN (SELECT id FROM feature_requests WHERE title LIKE ?)").bind(`${PREFIX}%`).run();
  await env.DB.prepare("DELETE FROM feature_requests WHERE title LIKE ?").bind(`${PREFIX}%`).run();
}

describe("web body validation", () => {
  beforeEach(() => {
    __setIncidentClientOverrides({ slack: () => new FakeSlackClient(false), summarizer: () => new FakeSummarizer() });
    __setRequestsSlackClient(() => new FakeSlackClient(false));
    // No real Slack call for the engineering user group (#586).
    __setUsergroupClient({ listUsers: async () => [], setUsers: async () => {} });
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setRequestsSlackClient(undefined);
    __setUsergroupClient(null);
    await clean();
  });
  afterAll(clean);

  async function incidentWithPostmortem() {
    const d = await call("POST", "/api/incidents", { name: `${PREFIX}pm` });
    expect(d.status).toBe(201);
    const id = d.body.incidentId as string;
    created.push(id);
    const saved = await call("PUT", `/api/incidents/${id}/postmortem`, { summary: "Keep me", action_items: ["Fix the thing"] });
    expect(saved.status).toBe(200);
    return id;
  }

  it("post-mortem save: a wrong-typed field is refused, not saved as empty", async () => {
    const id = await incidentWithPostmortem();
    const r = await call("PUT", `/api/incidents/${id}/postmortem`, { summary: 123, action_items: ["Fix the thing"] });
    expect(r).toMatchObject({ status: 400, body: { error: "invalid_summary" } });
    const pm = await call("GET", `/api/incidents/${id}/postmortem`);
    expect(pm.body.summary).toBe("Keep me");
  });

  it("post-mortem save: a non-list action_items is refused, not a delete-all", async () => {
    const id = await incidentWithPostmortem();
    const r = await call("PUT", `/api/incidents/${id}/postmortem`, { summary: "Keep me", action_items: "Fix the thing" });
    expect(r).toMatchObject({ status: 400, body: { error: "invalid_action_items" } });
    const pm = await call("GET", `/api/incidents/${id}/postmortem`);
    expect(pm.body.action_items).toHaveLength(1);
  });

  it('action item: done:"true" is refused instead of reopening the item', async () => {
    const id = await incidentWithPostmortem();
    const item = (await call("GET", `/api/incidents/${id}/postmortem`)).body.action_items[0].id as string;
    expect((await call("POST", `/api/postmortem-action-items/${item}`, { done: true })).status).toBe(200);
    const r = await call("POST", `/api/postmortem-action-items/${item}`, { done: "true" });
    expect(r).toMatchObject({ status: 400, body: { error: "bad_done" } });
    const row = await new D1Db(env.DB).get<{ done: number }>("SELECT done FROM postmortem_action_items WHERE id = ?", [item]);
    expect(row?.done).toBe(1);
  });

  it("action item: due_at refuses days that don't exist and non-date text, keeps the stored date", async () => {
    const id = await incidentWithPostmortem();
    const item = (await call("GET", `/api/incidents/${id}/postmortem`)).body.action_items[0].id as string;
    expect((await call("POST", `/api/postmortem-action-items/${item}`, { due_at: "2027-03-02T12:00:00.000Z" })).status).toBe(200);
    for (const bad of ["2027-02-30T12:00:00.000Z", "2027-11-31", "1", "banana 7"]) {
      const r = await call("POST", `/api/postmortem-action-items/${item}`, { due_at: bad });
      expect(r, bad).toMatchObject({ status: 400, body: { error: "bad_due_at" } });
    }
    const row = await new D1Db(env.DB).get<{ due_at: string }>("SELECT due_at FROM postmortem_action_items WHERE id = ?", [item]);
    expect(row?.due_at).toBe("2027-03-02T12:00:00.000Z");
    expect((await call("POST", `/api/postmortem-action-items/${item}`, { due_at: "2027-03-05" })).status).toBe(200);
    expect((await call("POST", `/api/postmortem-action-items/${item}`, { due_at: null })).status).toBe(200);
  });

  it("responders: a wrong-typed phone is refused (it used to save as no phone)", async () => {
    const r = await call("POST", "/api/oncall/responders", { id: RESP, name: "Val", phone: 61400000000 });
    expect(r).toMatchObject({ status: 400, body: { error: "invalid_phone" } });
    const row = await new D1Db(env.DB).get("SELECT id FROM oncall_responders WHERE id = ?", [RESP]);
    expect(row).toBeFalsy();
  });

  it("responders: PATCH with a wrong-typed field is refused, not a silent no-op", async () => {
    expect((await call("POST", "/api/oncall/responders", { id: RESP, name: "Val", phone: "+61400000000" })).status).toBe(201);
    expect(await call("PATCH", `/api/oncall/responders/${RESP}`, { active: "no" })).toMatchObject({ status: 400, body: { error: "invalid_active" } });
    expect((await call("PATCH", `/api/oncall/responders/${RESP}`, { phone: null })).status).toBe(200); // null still clears
  });

  it("responders: a phone is saved without spaces, and one that isn't international is refused (#747)", async () => {
    const stored = async () =>
      (await new D1Db(env.DB).get<{ phone: string | null }>("SELECT phone FROM oncall_responders WHERE id = ?", [RESP]))?.phone;
    const refused = { status: 400, body: { error: "invalid_phone", message: expect.stringContaining("international format") } };
    for (const phone of ["0412345678", "call me", "+0412345678"]) {
      expect(await call("POST", "/api/oncall/responders", { id: RESP, name: "Val", phone })).toMatchObject(refused);
    }
    expect(await stored()).toBeUndefined(); // nobody was added
    expect((await call("POST", "/api/oncall/responders", { id: RESP, name: "Val", phone: "+61 412 345 678" })).status).toBe(201);
    expect(await stored()).toBe("+61412345678");
    expect(await call("PATCH", `/api/oncall/responders/${RESP}`, { phone: "0412345678" })).toMatchObject(refused);
    expect(await stored()).toBe("+61412345678");
    expect((await call("PATCH", `/api/oncall/responders/${RESP}`, { phone: "\u202a+1 (415) 555\u20110100\u202c" })).status).toBe(200);
    expect(await stored()).toBe("+14155550100");
    expect((await call("PATCH", `/api/oncall/responders/${RESP}`, { name: "Val 2" })).status).toBe(200); // not sent: kept
    expect(await stored()).toBe("+14155550100");
    expect((await call("PATCH", `/api/oncall/responders/${RESP}`, { phone: "" })).status).toBe(200);
    expect(await stored()).toBeNull();
  });

  it("responders: a reorder list with a non-id item is refused, not shifted", async () => {
    expect(await call("POST", "/api/oncall/responders/reorder", { ids: [RESP, 7] })).toMatchObject({ status: 400, body: { error: "invalid_ids" } });
    expect(await call("POST", "/api/oncall/responders/reorder", {})).toMatchObject({ status: 400, body: { error: "invalid_ids" } });
  });

  it("maintenance: a wrong-typed body or component list is refused", async () => {
    const base = { title: `${PREFIX}mw`, starts_at: new Date(Date.now() + 3600e3).toISOString(), ends_at: new Date(Date.now() + 7200e3).toISOString() };
    expect(await call("POST", "/api/maintenance", { ...base, body: 5 })).toMatchObject({ status: 400, body: { error: "invalid_body" } });
    expect(await call("POST", "/api/maintenance", { ...base, components: "cmp_ordering" })).toMatchObject({ status: 400, body: { error: "invalid_components" } });
  });

  it("overrides and maintenance: a day that doesn't exist (30 February) is refused, not moved to March", async () => {
    const mw = { title: `${PREFIX}feb`, starts_at: "2099-02-30T01:00:00Z", ends_at: "2099-02-30T03:00:00Z" };
    expect(await call("POST", "/api/maintenance", mw)).toMatchObject({ status: 400, body: { error: "invalid_dates" } });
    const ov = { responder: RESP, starts_at: "2099-02-28T00:00:00Z", ends_at: "2099-02-30T00:00:00Z" };
    expect(await call("POST", "/api/oncall/overrides", ov)).toMatchObject({ status: 400, body: { error: "invalid_dates" } });
  });

  it("feature requests: editing details with a wrong type is refused, not a wipe", async () => {
    const fr = await call("POST", "/api/feature-requests", { title: `${PREFIX}idea`, details: "Some detail" });
    expect(fr.status).toBe(201);
    const r = await call("PATCH", `/api/feature-requests/${fr.body.id}`, { details: 5 });
    expect(r).toMatchObject({ status: 400, body: { error: "invalid_details" } });
    const row = await new D1Db(env.DB).get<{ details: string }>("SELECT details FROM feature_requests WHERE id = ?", [fr.body.id]);
    expect(row?.details).toBe("Some detail");
  });
});
