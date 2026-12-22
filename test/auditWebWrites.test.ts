// Web writes that used to leave no audit entry (#390): cancelling a maintenance
// window, on-call overrides and roster edits, post-mortem draft saves and
// follow-up changes.
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { scheduleMaintenance } from "../src/maintenance/service";

const SECRET = "e2e-signing-secret";
const ME = "U_AUDWEB";
const RESP = "UAUDWEBR1";
const INC = "inc_audweb";
const ITEM = "pmai_audweb";

async function cookie() {
  const session = makeSession({ user_id: ME, team_id: "T_E2E", name: "Auditor" });
  return `${SESSION_COOKIE}=${await signSession(session, SECRET)}`;
}

async function call(method: string, path: string, body?: unknown) {
  return SELF.fetch(`https://example.com${path}`, {
    method,
    headers: { "content-type": "application/json", Cookie: await cookie() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function rows(action: string) {
  const r = await env.DB.prepare("SELECT actor, target_type, target_id, detail FROM audit_log WHERE action = ? AND actor = ?")
    .bind(action, `web:${ME}`)
    .all<{ actor: string; target_type: string | null; target_id: string | null; detail: string | null }>();
  return r.results;
}

async function clean() {
  await env.DB.prepare("DELETE FROM audit_log WHERE actor = ?").bind(`web:${ME}`).run();
  await env.DB.prepare("DELETE FROM maintenance_windows WHERE title LIKE 'AUDWEB_%'").run();
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE responder = ?").bind(RESP).run();
  await env.DB.prepare("DELETE FROM oncall_responders WHERE id = ?").bind(RESP).run();
  await env.DB.prepare("DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)").bind(INC).run();
  await env.DB.prepare("DELETE FROM postmortems WHERE incident_id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(INC).run();
}

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

describe("web writes are audited (#390)", () => {
  beforeEach(clean);
  afterEach(clean);

  it("cancelling a maintenance window records who cancelled it, labelled with its title", async () => {
    const w = await scheduleMaintenance(env as any, { title: "AUDWEB_window", components: [], starts_at: iso(3600_000), ends_at: iso(7200_000) });
    const res = await call("POST", `/api/maintenance/${w.id}/cancel`);
    expect(res.status).toBe(200);
    const got = await rows("maintenance.cancel");
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ target_type: "maintenance", target_id: w.id });

    const audit = (await (await call("GET", `/api/audit?target=${w.id}`)).json()) as { entries: { action: string; target_label: string | null }[] };
    expect(audit.entries.find((e) => e.action === "maintenance.cancel")?.target_label).toBe("AUDWEB_window");

    // A second cancel is a 404 and adds nothing.
    expect((await call("POST", `/api/maintenance/${w.id}/cancel`)).status).toBe(404);
    expect(await rows("maintenance.cancel")).toHaveLength(1);
  });

  it("an on-call override and roster edits are audited", async () => {
    await env.DB.prepare("INSERT INTO oncall_responders (id, name, active, sort_order) VALUES (?, 'Audit Responder', 1, 99)").bind(RESP).run();
    const res = await call("POST", "/api/oncall/overrides", { responder: RESP, starts_at: iso(3600_000), ends_at: iso(7200_000) });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const ov = await rows("oncall.override.set");
    expect(ov).toHaveLength(1);
    expect(ov[0]).toMatchObject({ target_type: "user", target_id: RESP });
    expect(JSON.parse(ov[0].detail!)).toMatchObject({ shift_id: id });

    expect((await call("PATCH", `/api/oncall/responders/${RESP}`, { phone: "+61400000000" })).status).toBe(200);
    const upd = await rows("oncall.responder.update");
    expect(upd).toHaveLength(1);
    // The number itself is not written to the audit log.
    expect(JSON.parse(upd[0].detail!)).toEqual({ phone: "changed" });
  });

  it("a post-mortem draft save and a follow-up change are audited; an unknown follow-up is not", async () => {
    await env.DB.prepare("INSERT INTO incidents (id, name, status, created_at) VALUES (?, 'Audit web', 'resolved', '2026-12-01T00:00:00Z')").bind(INC).run();
    const saved = await call("PUT", `/api/incidents/${INC}/postmortem`, { summary: "s", action_items: ["Add a test"] });
    expect(saved.status).toBe(200);
    expect(await rows("postmortem.save")).toHaveLength(1);

    const item = await env.DB.prepare("SELECT a.id FROM postmortem_action_items a JOIN postmortems p ON p.id = a.postmortem_id WHERE p.incident_id = ?").bind(INC).first<{ id: string }>();
    expect((await call("POST", `/api/postmortem-action-items/${item!.id}`, { done: true })).status).toBe(200);
    const ai = await rows("postmortem.action_item.update");
    expect(ai).toHaveLength(1);
    expect(ai[0]).toMatchObject({ target_type: "action_item", target_id: item!.id });
    expect(JSON.parse(ai[0].detail!)).toEqual({ done: true });

    expect((await call("POST", `/api/postmortem-action-items/${ITEM}`, { done: true })).status).toBe(404);
    expect(await rows("postmortem.action_item.update")).toHaveLength(1);
  });
});
