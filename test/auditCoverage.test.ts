// Audit coverage for Slack and system actors (#96). The web boundary is covered
// in audit.test.ts; these check that actions taken from Slack (buttons, slash
// commands) and by the system (alert ingest, cron maintenance) are audited too.
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { handleSlackCommand, __setCommandsSlackClient } from "../src/slack/commands";
import { CLAIM_ACTION_PREFIX, __setRolesSlackClient } from "../src/roles/service";
import { __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { ingestAlert } from "../src/oncall/alerts";
import { declareIncident } from "../src/incidents/commands";
import { reconcileMaintenance, scheduleMaintenance } from "../src/maintenance/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

const SIGNING_SECRET = "e2e-signing-secret";
const INC = "inc_auditcov";
const CHAN = "C_AUDITCOV";
const DEDUP = "auditcov-dedup";
const enc = new TextEncoder();
const declared: string[] = [];

async function sign(raw: string, ts: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${ts}:${raw}`));
  return `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function signedRequest(path: string, raw: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "X-Slack-Request-Timestamp": ts,
      "X-Slack-Signature": await sign(raw, ts),
    },
    body: raw,
  });
}

async function auditRows(targetId: string) {
  const r = await env.DB.prepare("SELECT actor, action, source, detail FROM audit_log WHERE target_id = ? ORDER BY at")
    .bind(targetId)
    .all<{ actor: string; action: string; source: string; detail: string | null }>();
  return r.results;
}

async function seed() {
  await env.DB.prepare("INSERT OR IGNORE INTO incidents (id, name, status, created_at) VALUES (?, 'Audit coverage', 'investigating', '2026-09-03T01:00:00Z')")
    .bind(INC)
    .run();
  await env.DB.prepare("INSERT OR IGNORE INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)").bind(CHAN, INC, INC).run();
}

async function clean() {
  for (const id of declared.splice(0)) {
    for (const t of ["incident_roles", "incident_updates", "incident_resolution_requests", "incident_suggestions", "incident_messages", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
  }
  for (const t of ["incident_roles", "incident_updates", "incident_resolution_requests", "incident_suggestions", "incident_channels"]) {
    await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(INC).run();
  }
  await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(INC).run();
}

describe("audit coverage: Slack actors", () => {
  beforeEach(async () => {
    const fake = new FakeSlackClient(false);
    __setRolesSlackClient(() => fake);
    __setCommandsSlackClient(() => fake);
    __setJointResolveSlackClient(() => fake);
    __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
    await clean();
    await seed();
  });
  afterEach(async () => {
    __setRolesSlackClient(undefined);
    __setCommandsSlackClient(undefined);
    __setJointResolveSlackClient(undefined);
    __resetIncidentClientOverrides();
    await clean();
  });

  it("audits a role claim from a Slack button", async () => {
    const payload = {
      type: "block_actions",
      user: { id: "U_AUDIT" },
      channel: { id: CHAN },
      actions: [{ action_id: `${CLAIM_ACTION_PREFIX}engineering_lead`, value: "engineering_lead" }],
    };
    const ctx = createExecutionContext();
    await handleSlackInteractivity(await signedRequest("/slack/interactivity", `payload=${encodeURIComponent(JSON.stringify(payload))}`), env as any, ctx);
    await waitOnExecutionContext(ctx);
    const rows = await auditRows(INC);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: "slack:U_AUDIT", action: "incident.role.claim", source: "slack" });
    expect(JSON.parse(rows[0].detail!)).toEqual({ role: "engineering_lead", outcome: "claimed", previous: null });
  });

  it("audits slash-command status changes and resolve requests", async () => {
    // A real (DO-backed) incident: status updates go through the Durable Object.
    const { incidentId, channelId } = await declareIncident(env as any, "Audit coverage slash");
    declared.push(incidentId);
    for (const text of ["status identified Found it", "resolve all good"]) {
      const raw = new URLSearchParams({ command: "/incident", text, user_id: "U_AUDIT", channel_id: channelId }).toString();
      const ctx = createExecutionContext();
      await handleSlackCommand(await signedRequest("/slack/commands", raw), env as any, ctx);
      await waitOnExecutionContext(ctx);
    }
    const rows = await auditRows(incidentId);
    expect(rows.map((r) => r.action)).toEqual(["incident.update.post", "incident.resolve.request"]);
    expect(rows.every((r) => r.actor === "slack:U_AUDIT" && r.source === "slack")).toBe(true);
    expect(JSON.parse(rows[0].detail!)).toMatchObject({ status: "identified", via: "slash" });
  });
});

describe("audit coverage: system actors", () => {
  afterEach(async () => {
    const ids = await env.DB.prepare("SELECT id FROM oncall_alerts WHERE dedup_key = ?").bind(DEDUP).all<{ id: string }>();
    for (const { id } of ids.results) await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM oncall_alerts WHERE dedup_key = ?").bind(DEDUP).run();
  });

  it("audits alert creation and auto-resolve as the monitoring source", async () => {
    const out = await ingestAlert(env as any, { title: "x", dedup_key: DEDUP, source: "monitor-x", route: "external" });
    expect(out.result).toBe("created");
    const id = out.result === "created" ? out.alert.id : "";
    await ingestAlert(env as any, { title: "x", dedup_key: DEDUP, source: "monitor-x", status: "resolved" });
    const rows = await auditRows(id);
    expect(rows.map((r) => [r.actor, r.action, r.source])).toEqual([
      ["system:monitor-x", "alert.create", "system"],
      ["system:monitor-x", "alert.auto_resolve", "system"],
    ]);
  });

  it("audits cron maintenance activation and completion", async () => {
    const w = await scheduleMaintenance(env as any, {
      title: "Audit coverage window",
      starts_at: "2001-01-01T00:00:00.000Z",
      ends_at: "2001-01-01T01:00:00.000Z",
    });
    await reconcileMaintenance(env as any, new Date("2001-01-01T00:30:00.000Z"));
    await reconcileMaintenance(env as any, new Date("2001-01-01T02:00:00.000Z"));
    const rows = await auditRows(w.id);
    expect(rows.map((r) => [r.actor, r.action])).toEqual([
      ["system:maintenance", "maintenance.activate"],
      ["system:maintenance", "maintenance.complete"],
    ]);
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(w.id).run();
    await env.DB.prepare("DELETE FROM maintenance_windows WHERE id = ?").bind(w.id).run();
  });
});
