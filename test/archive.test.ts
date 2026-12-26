import { env, SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { declareIncident, __setDeclareSlackClient } from "../src/incidents/commands";
import { __setDashboardSlackClient, dashboardBlocks, ARCHIVE_ACTION } from "../src/incidents/dashboard";
import { archiveIncident, unarchiveIncident, sweepAutoArchiveDrills, __setArchiveSlackClient } from "../src/incidents/archive";
import { loadArchivedIncidents, loadStatus } from "../src/ui/statusPage";
import { listIncidentHistory } from "../src/reporting/followups";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { D1Db } from "../src/status/d1";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import type { Env } from "../src/env";

// Archiving drills and force-closed incidents (#624): channel archived, out of
// the default lists, nothing deleted, and it can be undone.
const E = env as unknown as Env;
const SIGNING = "e2e-signing-secret";
const PERSON = "U0ARCHIVER1";
const created: string[] = [];
let slack: FakeSlackClient;

async function declare(name: string, opts: { drill?: boolean; resolved?: boolean; forceClosed?: boolean } = {}) {
  const r = await declareIncident(E, opts.drill ? `[DRILL] ${name}` : name);
  created.push(r.incidentId);
  if (opts.drill) await env.DB.prepare("UPDATE incidents SET is_drill = 1 WHERE id = ?").bind(r.incidentId).run();
  if (opts.resolved || opts.forceClosed) {
    await env.DB.prepare("UPDATE incidents SET status = 'resolved', resolved_at = ?, force_closed_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), opts.forceClosed ? new Date().toISOString() : null, r.incidentId).run();
  }
  return r;
}
const row = (id: string) => env.DB.prepare("SELECT archived_at, archived_by FROM incidents WHERE id = ?").bind(id).first<{ archived_at: string | null; archived_by: string | null }>();
const cookie = async () => `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: PERSON, team_id: "T_E2E", name: "Pat" }), SIGNING)}`;

beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setDeclareSlackClient(() => slack);
  __setDashboardSlackClient(() => slack);
  __setArchiveSlackClient(() => slack);
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setDeclareSlackClient(undefined);
  __setDashboardSlackClient(undefined);
  __setArchiveSlackClient(undefined);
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

describe("archiving (#624)", () => {
  it("refuses an open incident and an ordinary resolved one", async () => {
    const open = await declare("Archive: open drill", { drill: true });
    expect(await archiveIncident(E, slack, open.incidentId, `web:${PERSON}`, "web")).toMatchObject({ ok: false, error: "open" });
    const real = await declare("Archive: resolved real", { resolved: true });
    expect(await archiveIncident(E, slack, real.incidentId, `web:${PERSON}`, "web")).toMatchObject({ ok: false, error: "not_archivable" });
    expect((await row(real.incidentId))!.archived_at).toBeNull();
  });

  it("archives a closed drill: channel archived, out of the lists, audited; unarchive brings it back", async () => {
    const d = await declare("Archive: closed drill", { drill: true, resolved: true });
    const r = await archiveIncident(E, slack, d.incidentId, `web:${PERSON}`, "web");
    expect(r).toMatchObject({ ok: true, channel: "archived" });
    expect(slack.archived).toContain(d.channelId);
    expect(await row(d.incidentId)).toMatchObject({ archived_by: `web:${PERSON}` });
    const status = await loadStatus(E, makeSession({ user_id: PERSON, team_id: "T_E2E", name: "Pat" }));
    expect(status.incidents.some((i) => i.id === d.incidentId)).toBe(false);
    expect((await listIncidentHistory(new D1Db(env.DB), { include_drills: true })).some((i) => i.id === d.incidentId)).toBe(false);
    const open = await declare("Archive: drill not archived", { drill: true });
    const withArchived = await listIncidentHistory(new D1Db(env.DB), { include_drills: true, include_archived: true, limit: 500 });
    expect(withArchived.find((i) => i.id === d.incidentId)).toMatchObject({ archived: true, is_drill: true });
    expect(withArchived.find((i) => i.id === open.incidentId)).toMatchObject({ archived: false });
    // On its own include_archived adds no rows, but still marks them (#670).
    const alone = await listIncidentHistory(new D1Db(env.DB), { include_archived: true, limit: 500 });
    expect(alone.some((i) => i.id === d.incidentId)).toBe(false);
    expect(alone.every((i) => i.archived === false)).toBe(true);
    // Without it, rows carry no archived field.
    const plain = await listIncidentHistory(new D1Db(env.DB), { include_drills: true, limit: 500 });
    expect(plain.find((i) => i.id === open.incidentId)).not.toHaveProperty("archived");
    expect((await loadArchivedIncidents(E)).some((i) => i.id === d.incidentId)).toBe(true);
    const audit = await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'incident.archive' AND target_id = ?").bind(d.incidentId).first<{ actor: string }>();
    expect(audit!.actor).toBe(`web:${PERSON}`);
    // Again: already archived, nothing more happens.
    expect(await archiveIncident(E, slack, d.incidentId, `web:${PERSON}`, "web")).toMatchObject({ ok: true, already: true });

    expect(await unarchiveIncident(E, slack, d.incidentId, `web:${PERSON}`, "web")).toMatchObject({ ok: true, channel: "unarchived" });
    expect(slack.unarchived).toContain(d.channelId);
    expect((await row(d.incidentId))!.archived_at).toBeNull();
    expect((await loadStatus(E, makeSession({ user_id: PERSON, team_id: "T_E2E", name: "Pat" }))).incidents.some((i) => i.id === d.incidentId)).toBe(true);
  });

  it("archives a force-closed real incident, and still archives it when Slack refuses the channel", async () => {
    const f = await declare("Archive: force closed", { forceClosed: true });
    slack.archiveChannel = async () => { throw new Error("slack conversations.archive failed: not_in_channel"); };
    const r = await archiveIncident(E, slack, f.incidentId, `slack:${PERSON}`, "slack");
    expect(r).toMatchObject({ ok: true, channel: "failed" });
    expect((await row(f.incidentId))!.archived_at).not.toBeNull();
    // A real force-closed incident is never listed, whatever is asked for (#557, #670).
    const all = await listIncidentHistory(new D1Db(env.DB), { include_drills: true, include_archived: true, limit: 500 });
    expect(all.some((i) => i.id === f.incidentId)).toBe(false);
  });

  it("the web archives one, several at once, and lists the archived", async () => {
    const a = await declare("Archive: web one", { drill: true, resolved: true });
    const b = await declare("Archive: web two", { forceClosed: true });
    const open = await declare("Archive: web open", { drill: true });
    const c = await cookie();
    const one = await SELF.fetch(`https://x/api/incidents/${a.incidentId}/archive`, { method: "POST", headers: { Cookie: c, "content-type": "application/json" }, body: "{}" });
    expect(one.status).toBe(200);
    const bulk = await SELF.fetch("https://x/api/archive", { method: "POST", headers: { Cookie: c, "content-type": "application/json" }, body: JSON.stringify({ ids: [b.incidentId, open.incidentId] }) });
    const { results } = (await bulk.json()) as { results: { ok: boolean; incidentId: string; error?: string }[] };
    expect(results).toEqual([
      expect.objectContaining({ ok: true, incidentId: b.incidentId }),
      expect.objectContaining({ ok: false, incidentId: open.incidentId, error: "open" }),
    ]);
    const list = (await (await SELF.fetch("https://x/api/archived-incidents", { headers: { Cookie: c } })).json()) as { incidents: { id: string }[] };
    expect(list.incidents.map((i) => i.id)).toEqual(expect.arrayContaining([a.incidentId, b.incidentId]));
    const back = await SELF.fetch(`https://x/api/incidents/${a.incidentId}/unarchive`, { method: "POST", headers: { Cookie: c, "content-type": "application/json" }, body: "{}" });
    expect(back.status).toBe(200);
  });

  it("the closed card offers Archive (with a confirm) only for a closed drill or force-closed incident", () => {
    const base = { incidentId: "INC-9", name: "x", severity: "sev3", routingPath: "internal", holders: {} } as const;
    const has = (s: object) => JSON.stringify(dashboardBlocks({ ...base, ...s } as never)).includes(ARCHIVE_ACTION);
    expect(has({ status: "resolved", isDrill: true })).toBe(true);
    expect(has({ status: "resolved", forceClosed: true })).toBe(true);
    expect(has({ status: "resolved" })).toBe(false);
    expect(has({ status: "investigating", isDrill: true })).toBe(false);
    expect(has({ status: "resolved", isDrill: true, archived: true })).toBe(false);
    expect(JSON.stringify(dashboardBlocks({ ...base, status: "resolved", isDrill: true } as never))).toContain("Archive this channel?");
  });

  it("the card's Archive button archives it, saying so in the channel first", async () => {
    const d = await declare("Archive: from slack", { drill: true, resolved: true });
    const payload = { type: "block_actions", user: { id: PERSON }, channel: { id: d.channelId }, actions: [{ action_id: ARCHIVE_ACTION, value: d.incidentId }] };
    const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SIGNING), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = "v0=" + [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`)))].map((x) => x.toString(16).padStart(2, "0")).join("");
    const ctx = createExecutionContext();
    await handleSlackInteractivity(new Request("https://x/slack/interactivity", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig }, body: raw }), E, ctx);
    await waitOnExecutionContext(ctx);
    expect(slack.posted.some((p) => p.channel === d.channelId && p.text.includes(`<@${PERSON}> archived this channel`))).toBe(true);
    expect(slack.archived).toContain(d.channelId);
    expect((await row(d.incidentId))!.archived_by).toBe(`slack:${PERSON}`);
  });

  it("drills archive themselves 7 days after they close; open drills, real incidents and fresh unarchives don't (#626)", async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = new Date();
    const ago = (d: number) => new Date(now.getTime() - d * day).toISOString();
    const old = await declare("Auto: old drill", { drill: true, resolved: true });
    const fresh = await declare("Auto: fresh drill", { drill: true, resolved: true });
    const open = await declare("Auto: open drill", { drill: true });
    const real = await declare("Auto: real force closed", { forceClosed: true });
    const back = await declare("Auto: unarchived drill", { drill: true, resolved: true });
    await env.DB.prepare("UPDATE incidents SET resolved_at = ? WHERE id IN (?, ?, ?)").bind(ago(8), old.incidentId, real.incidentId, back.incidentId).run();
    await env.DB.prepare("UPDATE incidents SET resolved_at = ? WHERE id = ?").bind(ago(6), fresh.incidentId).run();
    await env.DB.prepare("UPDATE incidents SET created_at = ? WHERE id = ?").bind(ago(30), open.incidentId).run();
    await env.DB.prepare("UPDATE incidents SET unarchived_at = ? WHERE id = ?").bind(ago(3), back.incidentId).run();

    await sweepAutoArchiveDrills(E, now);
    expect((await row(old.incidentId))).toMatchObject({ archived_by: "system:auto-archive" });
    expect(slack.archived).toContain(old.channelId);
    expect(slack.posted.some((p) => p.channel === old.channelId && p.text.includes("Archived automatically, 7 days after this drill closed"))).toBe(true);
    for (const r of [fresh, open, real, back]) expect((await row(r.incidentId))!.archived_at).toBeNull();
    const audit = await env.DB.prepare("SELECT actor, source FROM audit_log WHERE action = 'incident.archive' AND target_id = ?").bind(old.incidentId).first<{ actor: string; source: string }>();
    expect(audit).toEqual({ actor: "system:auto-archive", source: "system" });

    // Unarchiving restarts the 7 days from the unarchive.
    await unarchiveIncident(E, slack, old.incidentId, `web:${PERSON}`, "web");
    await sweepAutoArchiveDrills(E, new Date(now.getTime() + day));
    expect((await row(old.incidentId))!.archived_at).toBeNull();
    await sweepAutoArchiveDrills(E, new Date(now.getTime() + 8 * day));
    expect((await row(old.incidentId))!.archived_at).not.toBeNull();
  });

  it("works through a backlog a few at a time", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 7; n++) ids.push((await declare(`Auto: backlog ${n}`, { drill: true, resolved: true })).incidentId);
    const long = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
    for (const id of ids) await env.DB.prepare("UPDATE incidents SET resolved_at = ? WHERE id = ?").bind(long, id).run();
    const first = await sweepAutoArchiveDrills(E);
    expect(first.archived).toBeLessThanOrEqual(5);
    await sweepAutoArchiveDrills(E);
    await sweepAutoArchiveDrills(E);
    for (const id of ids) expect((await row(id))!.archived_at).not.toBeNull();
  });
});
