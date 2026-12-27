import { env, SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { DRILLS_ONLY_NOTICE, DRILLS_ONLY_REFUSAL, DrillsOnlyError, isDrillsOnly, slashText } from "../src/incidents/drillsOnly";
import { handleSlackCommand, __setCommandsSlackClient } from "../src/slack/commands";
import { routeSlackEvent, __setRouterSlackClient } from "../src/slack/eventRouter";
import { declareModalView, homeBlocks, publishHomeView, toggleStakeholder, __setStakeholderSlackClient } from "../src/stakeholders/service";
import { __setUsergroupClient } from "../src/teams/service";
import { dispatchMcp } from "../src/mcp/server";
import { __setPartnerFetch } from "../src/oncall/partnerMonitor";
import { ingestAlert } from "../src/oncall/alerts";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { toDrillsOnlyManifest, DRILLS_ONLY_DROPPED_SCOPES } from "../scripts/manifestDrillsOnly";
import type { Env } from "../src/env";

// Drills-only mode (#547): a deploy flag that refuses everything real.
const E = env as unknown as Env;
const DE = { ...E, DRILLS_ONLY: "true" } as Env;
const SIGNING = "e2e-signing-secret"; // vitest.config.ts
const ALERT_SECRET = "e2e-alert-secret";
const ZENDESK_SECRET = "e2e-zendesk-secret";
const USER = "UDRILLONLY01";
const opened: string[] = [];
let slack: FakeSlackClient;

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}

async function slash(command: string, text: string, channel: string, e: Env = DE): Promise<string> {
  const raw = new URLSearchParams({ command, text, user_id: USER, channel_id: channel, trigger_id: "t" }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = "v0=" + (await hmac(SIGNING, `v0:${ts}:${raw}`));
  const ctx = createExecutionContext();
  const res = await handleSlackCommand(
    new Request("https://x/slack/commands", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
      body: raw,
    }),
    e,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return ((await res.json()) as { text?: string }).text ?? "";
}

async function call(e: Env, req: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function countIncidents(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents").first<{ n: number }>())!.n;
}

async function latestByName(like: string): Promise<{ id: string; name: string; is_drill: number } | null> {
  return env.DB.prepare("SELECT id, name, is_drill FROM incidents WHERE name LIKE ? ORDER BY created_at DESC LIMIT 1")
    .bind(like).first();
}

beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setDeclareSlackClient(() => slack);
  __setCommandsSlackClient(() => slack);
  __setRouterSlackClient(() => slack);
  __setStakeholderSlackClient(() => slack);
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setDeclareSlackClient(undefined);
  __setCommandsSlackClient(undefined);
  __setRouterSlackClient(undefined);
  __setStakeholderSlackClient(undefined);
  __setUsergroupClient(null);
  vi.restoreAllMocks();
});
afterAll(async () => {
  const rows = await env.DB.prepare("SELECT id FROM incidents WHERE name LIKE '%drills-only test%'").all<{ id: string }>();
  for (const id of [...opened, ...rows.results.map((r) => r.id)]) {
    for (const t of ["incident_updates", "incident_channels", "incident_messages", "incident_roles", "audit_log"]) {
      const col = t === "audit_log" ? "target_id" : "incident_id";
      await env.DB.prepare(`DELETE FROM ${t} WHERE ${col} = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
});

describe("drills-only mode (#547)", () => {
  it("is off unless the flag says so, and rewrites /incident hints only when on", () => {
    expect(isDrillsOnly(E)).toBe(false);
    for (const v of ["true", "1", "YES", " on "]) expect(isDrillsOnly({ DRILLS_ONLY: v })).toBe(true);
    for (const v of ["", "false", "0", "no"]) expect(isDrillsOnly({ DRILLS_ONLY: v })).toBe(false);
    const hint = "Run `/incident drill page` here, or `/incident drill Checkout down`, or `/incident update x`.";
    expect(slashText(E, hint)).toBe(hint);
    expect(slashText(DE, hint)).toBe("Run `/drill page` here, or `/drill Checkout down`, or `/drill update x`.");
  });

  it("declareIncident refuses a real incident and opens nothing; a drill or practice declare still opens", async () => {
    const before = await countIncidents();
    await expect(declareIncident(DE, "drills-only test real")).rejects.toBeInstanceOf(DrillsOnlyError);
    await expect(declareIncident(DE, "drills-only test real")).rejects.toThrow(DRILLS_ONLY_REFUSAL);
    expect(await countIncidents()).toBe(before);
    const drill = await declareIncident(DE, "drills-only test flagged", undefined, undefined, undefined, { drill: true });
    opened.push(drill.incidentId);
    expect((await latestByName("%drills-only test flagged%"))?.name).toBe("[DRILL] drills-only test flagged");
    const practice = await declareIncident(DE, "[E2E] drills-only test practice", undefined, undefined, undefined, { practice: true });
    opened.push(practice.incidentId);
    // Off: a real declare works as before.
    const real = await declareIncident(E, "drills-only test off");
    opened.push(real.incidentId);
    expect((await latestByName("%drills-only test off%"))?.is_drill).not.toBe(1);
  });

  it("/incident is refused with the pointer to /drill, whatever the subcommand", async () => {
    for (const text of ["declare drills-only test x", "", "help", "update hello", "drill drills-only test y"]) {
      expect(await slash("/incident", text, "C_NOT_INCIDENT")).toBe(DRILLS_ONLY_REFUSAL);
    }
  });

  it("/drill help lists the drill commands, with the drill-mode notice when on", async () => {
    const on = await slash("/drill", "help", "C_NOT_INCIDENT");
    expect(on).toContain(DRILLS_ONLY_NOTICE);
    expect(on).toContain("`/drill page`");
    expect(on).not.toContain("/incident");
    const off = await slash("/drill", "", "C_NOT_INCIDENT", E);
    expect(off).not.toContain(DRILLS_ONLY_NOTICE);
    expect(off).toContain("`/drill <title>`");
  });

  it("/drill <title> and /drill start <title> start drills; hints in replies name /drill", async () => {
    await slash("/drill", "drills-only test bare", "C_DECLARES");
    const bare = await latestByName("%drills-only test bare%");
    expect(bare?.name).toBe("[DRILL] drills-only test bare");
    expect(bare?.is_drill).toBe(1);
    // `start` lets a title begin with a subcommand word.
    await slash("/drill", "start update drills-only test start", "C_DECLARES");
    expect((await latestByName("%drills-only test start%"))?.name).toBe("[DRILL] update drills-only test start");
    // `/drill page` outside a drill's channel says where to run it, as /drill.
    const page = await slash("/drill", "page", "C_NOT_INCIDENT");
    expect(page).toContain("/drill page");
    expect(page).not.toContain("/incident");
  });

  it("/drill's in-channel commands refuse on a real incident (mode off), so they can't touch one", async () => {
    const real = await declareIncident(E, "drills-only test real channel");
    opened.push(real.incidentId);
    for (const sub of ["update hi", "status identified", "resolve", "escalate <@U123>", "route minor"]) {
      const reply = await slash("/drill", sub, real.channelId, E);
      expect(reply, sub).toContain("is a real incident");
    }
    const upd = await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ? AND body LIKE '%hi%'")
      .bind(real.incidentId).first<{ n: number }>();
    expect(upd!.n).toBe(0);
  });

  it("an @mention declare is refused with the pointer, and opens nothing", async () => {
    const before = await countIncidents();
    const out = await routeSlackEvent(
      {
        type: "event_callback",
        event: { type: "app_mention", user: USER, channel: "C_SHARED", text: "<@UBOT> declare drills-only test mention", ts: "1.1" },
        authorizations: [{ user_id: "UBOT" }],
      } as never,
      DE,
    );
    expect(out.action).toBe("ignored");
    expect(await countIncidents()).toBe(before);
    expect(slack.ephemeral.some((m) => m.user === USER && m.text === DRILLS_ONLY_REFUSAL)).toBe(true);
  });

  it("web: a real declare is a 403 drills_only, a drill is opened, and /api/app-mode says which", async () => {
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: USER, team_id: "T_E2E", name: "Tester" }), SIGNING)}`;
    const post = (body: unknown) =>
      call(DE, new Request("https://x/api/incidents", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(body),
      }));
    const real = await post({ name: "drills-only test web real" });
    expect(real.status).toBe(403);
    expect(await real.json()).toMatchObject({ error: "drills_only" });
    const drill = await post({ name: "drills-only test web drill", drill: true });
    expect(drill.status).toBe(201);
    opened.push(((await drill.json()) as { incidentId: string }).incidentId);
    expect(await (await call(DE, new Request("https://x/api/app-mode"))).json()).toEqual({ drills_only: true });
    expect(await (await SELF.fetch("https://x/api/app-mode")).json()).toEqual({ drills_only: false });
  });

  it("an alert from before the flag can't be promoted to a real incident", async () => {
    const out = await ingestAlert(E, { title: "drills-only test old alert", status: "firing", route: "external", dedup_key: `drills-only-${Date.now()}` });
    const alertId = (out as { alert?: { id: string } }).alert?.id;
    expect(alertId).toBeTruthy();
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: USER, team_id: "T_E2E", name: "Tester" }), SIGNING)}`;
    const before = await countIncidents();
    const res = await call(DE, new Request(`https://x/api/oncall/alerts/${alertId}/promote`, { method: "POST", headers: { cookie } }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "drills_only" });
    expect(await countIncidents()).toBe(before);
    await env.DB.prepare("DELETE FROM oncall_escalations WHERE alert_id = ?").bind(alertId).run();
    await env.DB.prepare("DELETE FROM oncall_alerts WHERE id = ?").bind(alertId).run();
  });

  it("MCP raise_incident is a tool error with the refusal", async () => {
    const before = await countIncidents();
    const res = (await dispatchMcp(DE, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "raise_incident", arguments: { name: "drills-only test mcp" } },
    }, "drills-agent")) as { result: { isError: boolean; content: { text: string }[] } };
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("drills only");
    expect(await countIncidents()).toBe(before);
  });

  it("alert and Zendesk webhooks check the signature, then refuse with 403 drills_only and store nothing", async () => {
    const alerts = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM oncall_alerts").first<{ n: number }>())!.n;
    const before = await alerts();
    const alertBody = JSON.stringify({ title: "drills-only test alert", severity: "sev1" });
    const unsigned = await call(DE, new Request("https://x/api/alerts", { method: "POST", headers: { "content-type": "application/json" }, body: alertBody }));
    expect(unsigned.status).toBe(401);
    const signed = await call(DE, new Request("https://x/api/alerts", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Signature": `sha256=${await hmac(ALERT_SECRET, alertBody)}` },
      body: alertBody,
    }));
    expect(signed.status).toBe(403);
    expect(await signed.json()).toEqual({ error: "drills_only" });
    const zBody = JSON.stringify({ ticket: { id: 1, subject: "drills-only test zendesk", priority: "urgent" } });
    const z = await call(DE, new Request("https://x/api/alerts/zendesk", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Signature": `sha256=${await hmac(ZENDESK_SECRET, zBody)}` },
      body: zBody,
    }));
    expect(z.status).toBe(403);
    expect(await alerts()).toBe(before);
  });

  it("the cron skips the partner-status poll when on, and still polls when off", async () => {
    const feeds = JSON.stringify([{ id: "drillsonlyp", name: "Drills-only partner", url: "https://status.partner.example/api/v2/status.json" }]);
    const polled: string[] = [];
    __setPartnerFetch(async (u) => {
      polled.push(u);
      return Response.json({ status: { indicator: "none", description: "All good" } });
    });
    const at = new Date("2026-12-22T05:05:00Z").getTime(); // a 5th minute
    const tick = async (e: Env) => {
      const ctx = createExecutionContext();
      await worker.scheduled({ cron: "* * * * *", scheduledTime: at } as ScheduledController, { ...e, PARTNER_STATUS_FEEDS: feeds } as Env, ctx);
      await waitOnExecutionContext(ctx);
    };
    await tick(E);
    expect(polled.length).toBe(1);
    await tick(DE);
    expect(polled.length).toBe(1);
    __setPartnerFetch(undefined);
  });

  it("Home tab: the notice and 'Start a drill', no stakeholder button; a stale toggle writes no Slack group", async () => {
    const view = JSON.stringify(homeBlocks([], false, undefined, undefined, true));
    expect(view).toContain("Drill mode");
    expect(view).toContain("Start a drill");
    expect(view).not.toContain("stakeholder");
    const normal = JSON.stringify(homeBlocks([], false));
    expect(normal).toContain("Declare incident");
    expect(normal).not.toContain("Drill mode");
    expect(JSON.stringify(declareModalView(true))).toContain("Start a drill");
    const setUsers = vi.fn(async () => {});
    __setUsergroupClient({ listUsers: async () => [USER], setUsers });
    await toggleStakeholder({ ...DE, TEAM_STAKEHOLDERS_USERGROUP: "S_STAKE" } as Env, USER, false);
    expect(setUsers).not.toHaveBeenCalled();
  });

  it("the Home tab lists open drills under Recent drills when on, and hides them when off (#550)", async () => {
    const d = await declareIncident(DE, "drills-only test home tab", undefined, undefined, undefined, { drill: true });
    opened.push(d.incidentId);
    await publishHomeView(DE, USER);
    const on = JSON.stringify(slack.publishedViews.at(-1)?.blocks);
    expect(on).toContain("Recent drills");
    expect(on).toContain("drills-only test home tab");
    expect(on).not.toContain("No drills yet");
    await publishHomeView(E, USER);
    expect(JSON.stringify(slack.publishedViews.at(-1)?.blocks)).not.toContain("drills-only test home tab");
    // Nothing to list: the empty state talks about drills.
    expect(JSON.stringify(homeBlocks([], false, undefined, undefined, true))).toContain("No drills yet");
    expect(JSON.stringify(homeBlocks([], false))).toContain("No incidents yet");
  });

  it("the drills-only manifest registers /drill only and drops the user-group scopes", async () => {
    const raw = Object.values(
      import.meta.glob("../slack/manifest.template.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
    )[0].replaceAll("{{BASE_URL}}", "https://x.example").replaceAll("{{APP_NAME}}", "Incidents");
    const normal = JSON.parse(raw);
    const drills = toDrillsOnlyManifest(JSON.parse(raw));
    expect(normal.features.slash_commands.map((c: { command: string }) => c.command)).toEqual(["/incident"]);
    expect(drills.features.slash_commands).toEqual([
      expect.objectContaining({ command: "/drill", url: "https://x.example/slack/commands", should_escape: true }),
    ]);
    for (const s of DRILLS_ONLY_DROPPED_SCOPES) {
      expect(normal.oauth_config.scopes.bot).toContain(s);
      expect(drills.oauth_config.scopes.bot).not.toContain(s);
    }
    // users:read.email stays: per-user MCP sign-in (#382) needs it.
    expect(drills.oauth_config.scopes.bot).toContain("users:read.email");
  });
});
