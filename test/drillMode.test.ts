import { env, SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { pageDrillOnCall } from "../src/incidents/drillPage";
import { __setNotifierSlackClient, __setNotifierTwilioClient } from "../src/oncall/notifier";
import { sweepEscalations } from "../src/oncall/escalation";
import { addDrillTeamMember, drillOnCall, removeDrillTeamMember, resolveDrillTeams } from "../src/teams/drill";
import { proposeStatuspageUpdate } from "../src/status/statuspageGate";
import { createJiraForIncident } from "../src/incidents/externalLinks";
import type { TwilioClient } from "../src/clients/twilio";
import { handleSlackCommand, __setCommandsSlackClient } from "../src/slack/commands";
import { __setUsergroupClient } from "../src/teams/service";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import type { Env } from "../src/env";

// Drill mode (#317): a drill only ever involves the drill teams.
const E = env as unknown as Env;
const ENG_A = "UDRILLENGA1";
const ENG_B = "UDRILLENGB1";
const STAKE = "UDRILLSTAKE1";
const REAL_STAKE = "UREALSTAKE01";
const REAL_ONCALL = "UREALONCALL1";
const MANAGER = "UREALMANAGER";
const declared: string[] = [];
let slack: FakeSlackClient;
let sms: { to: string; body: string }[];
let calls: { to: string; twiml: string }[];

const twilio: TwilioClient = {
  async sendSms(a: { to: string; body: string }) {
    sms.push({ to: a.to, body: a.body });
    return `SM${sms.length}`;
  },
  async placeCall(a: { to: string; twiml: string }) {
    calls.push({ to: a.to, twiml: a.twiml });
    return `CA${calls.length}`;
  },
} as TwilioClient;

function pagingEnv(): Env {
  return {
    ...E,
    ONCALL_MANAGER: MANAGER,
    ONCALL_FALLBACK_CHANNEL: "C_REAL_ALERTS",
    ONCALL_TWILIO_FROM: "+61400000000",
    ONCALL_ACK_TIMEOUT_MIN: "10",
  } as Env;
}

async function clearDrillState() {
  await env.DB.prepare("DELETE FROM oncall_escalations WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE is_drill = 1)").run();
  await env.DB.prepare("DELETE FROM oncall_alerts WHERE is_drill = 1").run();
  await env.DB.prepare("DELETE FROM drill_team_members").run();
}

beforeEach(async () => {
  slack = new FakeSlackClient();
  sms = [];
  calls = [];
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer(true) });
  __setDeclareSlackClient(() => slack);
  __setNotifierSlackClient(() => slack);
  __setNotifierTwilioClient(() => twilio);
  __setCommandsSlackClient(() => slack);
  // No real Slack call for the engineering user group: from CI it can take
  // seconds to fail with invalid_auth and time the test out (#586).
  __setUsergroupClient({ listUsers: async () => [], setUsers: async () => {} });
  await clearDrillState();
  await addDrillTeamMember(E, "engineering", ENG_A, "+61411111111");
  await addDrillTeamMember(E, "engineering", ENG_B);
  await addDrillTeamMember(E, "stakeholders", STAKE);
  // The real world a drill must leave alone: a stakeholder and an on-call engineer.
  await env.DB.prepare("INSERT OR IGNORE INTO incident_stakeholders (slack_user_id) VALUES (?)").bind(REAL_STAKE).run();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, 'Real On-call', '+61499999999', 1, 0)",
  ).bind(REAL_ONCALL).run();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES ('shift_drilltest', ?, '2000-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z', 1)",
  ).bind(REAL_ONCALL).run();
});

afterEach(() => {
  __resetIncidentClientOverrides();
  __setDeclareSlackClient(undefined);
  __setNotifierSlackClient(undefined);
  __setNotifierTwilioClient(undefined);
  __setCommandsSlackClient(undefined);
  __setUsergroupClient(null);
});

afterAll(async () => {
  await clearDrillState();
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = 'shift_drilltest'").run();
  await env.DB.prepare("DELETE FROM oncall_responders WHERE id = ?").bind(REAL_ONCALL).run();
  await env.DB.prepare("DELETE FROM incident_stakeholders WHERE slack_user_id = ?").bind(REAL_STAKE).run();
  for (const id of declared) {
    for (const t of ["incident_updates", "incident_messages", "incident_roles", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
});

async function startDrill(title = "Payments down"): Promise<{ incidentId: string; channelId: string }> {
  const r = await declareIncident(pagingEnv(), title, undefined, "sev1", undefined, { drill: true });
  declared.push(r.incidentId);
  return r;
}

const everyoneTouched = () =>
  JSON.stringify([slack.invited, slack.posted, slack.postedBlocks, slack.updated, sms, calls]);

describe("starting a drill", () => {
  it("is named and flagged as a drill, in a channel that says so", async () => {
    const { incidentId, channelId } = await startDrill();
    const row = await env.DB.prepare("SELECT name, is_drill FROM incidents WHERE id = ?").bind(incidentId).first<{ name: string; is_drill: number }>();
    expect(row).toEqual({ name: "[DRILL] Payments down", is_drill: 1 });
    expect(slack.created.at(-1)).toMatch(/^inc-\d+-drill$/);
    expect(slack.posted.some((m) => m.channel === channelId && /This is a drill/.test(m.text))).toBe(true);
  });

  it("invites the drill stakeholders and never the real ones", async () => {
    const { channelId } = await startDrill();
    const invited = slack.invited.filter((i) => i.channel === channelId).flatMap((i) => i.userIds);
    expect(invited).toContain(STAKE);
    expect(invited).not.toContain(REAL_STAKE);
  });

  it("a real incident still invites the real stakeholders, not the drill ones", async () => {
    const r = await declareIncident(pagingEnv(), "Real outage for drill test");
    declared.push(r.incidentId);
    expect(slack.created.at(-1)).toMatch(/^inc-\d+$/);
    expect(slack.posted.some((m) => /This is a drill/.test(m.text))).toBe(false);
    expect(JSON.stringify(slack.invited)).not.toContain(STAKE);
  });

  it("never proposes a Statuspage update or creates a Jira issue", async () => {
    const { incidentId } = await startDrill();
    const sp = await proposeStatuspageUpdate(
      { ...pagingEnv(), STATUSPAGE_API_KEY: "k", STATUSPAGE_PAGE_ID: "p" } as Env,
      slack,
      incidentId,
      { body: "x", status: "investigating" },
    );
    expect(sp).toEqual({ posted: false, reason: "drill" });
    const jira = await createJiraForIncident(
      { ...pagingEnv(), JIRA_BASE_URL: "https://jira.invalid", JIRA_EMAIL: "a@b", JIRA_API_TOKEN: "t", JIRA_PROJECT_KEY: "INC" } as Env,
      incidentId,
      "web:U1",
    );
    expect(jira).toEqual({ result: "drill" });
  });
});

describe("paging the drill on-call", () => {
  it("pages the drill on-call in the drill's channel, by Slack and SMS, and nobody real", async () => {
    const { incidentId, channelId } = await startDrill();
    const out = await pageDrillOnCall(pagingEnv(), incidentId, "UASKER00001");
    expect(out).toMatchObject({ result: "paged", target: ENG_A });
    // On the timeline, as an event (#602).
    const line = await env.DB.prepare("SELECT body, kind FROM incident_updates WHERE incident_id = ? AND body LIKE 'Drill on-call%'").bind(incidentId).first<{ body: string; kind: string }>();
    expect(line).toEqual({ body: `Drill on-call (<@${ENG_A}>) paged by <@UASKER00001>.`, kind: "event" });
    const page = slack.postedBlocks.at(-1)!;
    expect(page.channel).toBe(channelId);
    expect(JSON.stringify(page.blocks)).toContain(`<@${ENG_A}>`);
    expect(JSON.stringify(page.blocks)).toContain("Drill page");
    expect(JSON.stringify(page.blocks)).not.toContain("Create incident");
    expect(sms).toEqual([{ to: "+61411111111", body: expect.stringMatching(/^DRILL, not a real alert/) }]);
    const all = everyoneTouched();
    expect(all).not.toContain(REAL_ONCALL);
    expect(all).not.toContain("+61499999999");
    expect(all).not.toContain(MANAGER);
    expect(all).not.toContain("C_REAL_ALERTS");
  });

  it("moves up the ladder inside the drill team, without the on-call manager", async () => {
    const { incidentId } = await startDrill();
    const out = await pageDrillOnCall(pagingEnv(), incidentId, "UASKER00001");
    if (out.result !== "paged") throw new Error("expected a page");
    await sweepEscalations(pagingEnv(), new Date(Date.now() + 11 * 60_000));
    const levels = await env.DB.prepare("SELECT level, target FROM oncall_escalations WHERE alert_id = ? AND channel = 'slack' ORDER BY level")
      .bind(out.alertId)
      .all<{ level: number; target: string }>();
    expect(levels.results).toEqual([
      { level: 0, target: ENG_A },
      { level: 1, target: ENG_B },
    ]);
    expect(everyoneTouched()).not.toContain(MANAGER);
    expect(everyoneTouched()).not.toContain(REAL_ONCALL);
  });

  it("takes turns: the next drill's page goes to the next person", async () => {
    const first = await startDrill("First drill");
    expect(await pageDrillOnCall(pagingEnv(), first.incidentId, "UASKER00001")).toMatchObject({ target: ENG_A });
    const second = await startDrill("Second drill");
    expect(await pageDrillOnCall(pagingEnv(), second.incidentId, "UASKER00001")).toMatchObject({ target: ENG_B });
    expect((await drillOnCall(E, 2))?.id).toBe(ENG_A);
  });

  it("refuses a second page while one is running, a real incident, and an empty drill team", async () => {
    const { incidentId } = await startDrill();
    await pageDrillOnCall(pagingEnv(), incidentId, "UASKER00001");
    expect((await pageDrillOnCall(pagingEnv(), incidentId, "UASKER00001")).result).toBe("already_paging");

    const real = await declareIncident(pagingEnv(), "Real outage, no drill page");
    declared.push(real.incidentId);
    expect((await pageDrillOnCall(pagingEnv(), real.incidentId, "UASKER00001")).result).toBe("not_a_drill");

    await removeDrillTeamMember(E, "engineering", ENG_A);
    await removeDrillTeamMember(E, "engineering", ENG_B);
    const empty = await startDrill("Nobody to page");
    expect((await pageDrillOnCall(pagingEnv(), empty.incidentId, "UASKER00001")).result).toBe("no_drill_team");
  });

  it("stops paging once the drill is resolved", async () => {
    const { incidentId } = await startDrill();
    const out = await pageDrillOnCall(pagingEnv(), incidentId, "UASKER00001");
    if (out.result !== "paged") throw new Error("expected a page");
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    const before = slack.postedBlocks.length;
    await sweepEscalations(pagingEnv(), new Date(Date.now() + 11 * 60_000));
    expect(slack.postedBlocks.length).toBe(before);
    const a = await env.DB.prepare("SELECT status FROM oncall_alerts WHERE id = ?").bind(out.alertId).first<{ status: string }>();
    expect(a?.status).toBe("resolved");
  });
});

describe("drill teams", () => {
  it("lists members in order, with the real roster's phone as a fallback", async () => {
    await addDrillTeamMember(E, "engineering", REAL_ONCALL);
    const eng = (await resolveDrillTeams(E)).find((t) => t.key === "engineering")!;
    expect(eng.members).toEqual([ENG_A, ENG_B, REAL_ONCALL]);
    expect(eng.phones).toEqual({ [ENG_A]: "+61411111111", [ENG_B]: null, [REAL_ONCALL]: "+61499999999" });
  });
});

const SECRET = "e2e-signing-secret";

async function slash(text: string, channel: string): Promise<string> {
  const raw = new URLSearchParams({ command: "/incident", text, user_id: "UASKER00001", channel_id: channel, trigger_id: "t" }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`));
  const sig = "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const ctx = createExecutionContext();
  const res = await handleSlackCommand(
    new Request("https://x/slack/commands", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
      body: raw,
    }),
    E,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return ((await res.json()) as { text?: string }).text ?? "";
}

describe("/incident drill", () => {
  it("starts a drill, and `drill page` in its channel pages the drill on-call", async () => {
    expect(await slash("drill Checkout is slow", "C_SOMEWHERE")).toMatch(/Starting drill/);
    const row = await env.DB.prepare(
      "SELECT i.id, i.is_drill, c.channel FROM incidents i JOIN incident_channels c ON c.incident_id = i.id WHERE i.name = '[DRILL] Checkout is slow' ORDER BY i.created_at DESC LIMIT 1",
    ).first<{ id: string; is_drill: number; channel: string }>();
    expect(row?.is_drill).toBe(1);
    declared.push(row!.id);
    // The channel it was typed in is told it is practice.
    expect(slack.posted.some((m) => m.channel === "C_SOMEWHERE" && /started a drill/.test(m.text) && /not a real incident/.test(m.text))).toBe(true);

    expect(await slash("drill page", row!.channel)).toMatch(/Paging the drill on-call/);
    const page = slack.postedBlocks.at(-1)!;
    expect(page.channel).toBe(row!.channel);
    expect(JSON.stringify(page.blocks)).toContain(`<@${ENG_A}>`);
  });

  it("will not page from a real incident or outside a drill", async () => {
    const real = await declareIncident(E, "Real outage, slash drill page");
    declared.push(real.incidentId);
    expect(await slash("drill page", real.channelId)).toMatch(/real incident/);
    expect(await slash("drill page", "C_SOMEWHERE")).toMatch(/inside a drill's channel/);
    expect(slack.postedBlocks.some((b) => /Drill page/.test(JSON.stringify(b.blocks)))).toBe(false);
  });
});

describe("drill teams API", () => {
  it("needs a session, adds with a phone, lists, and removes", async () => {
    expect((await SELF.fetch("https://x/api/drill-teams/support/members", { method: "POST", body: "{}" })).status).toBe(401);
    const c = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: "T_E2E", name: "Den" }), SECRET)}`;
    const post = (team: string, body: unknown) =>
      SELF.fetch(`https://x/api/drill-teams/${team}/members`, {
        method: "POST",
        headers: { Cookie: c, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("nope", { user_id: "UDRILLAPI01" })).status).toBe(404);
    expect((await post("support", { user_id: "<!channel>" })).status).toBe(400);
    expect((await post("engineering", { user_id: "UDRILLAPI01", phone: "0412 345 678" })).status).toBe(400);
    expect((await post("engineering", { user_id: "UDRILLAPI01", phone: "+61 412 345 678" })).status).toBe(200);

    const body = (await (await SELF.fetch("https://x/api/teams", { headers: { Cookie: c } })).json()) as {
      drill_teams: { key: string; members: string[]; phones: Record<string, string | null> }[];
      drill_next_page: string | null;
    };
    const eng = body.drill_teams.find((t) => t.key === "engineering")!;
    expect(eng.members).toEqual([ENG_A, ENG_B, "UDRILLAPI01"]);
    expect(eng.phones.UDRILLAPI01).toBe("+61412345678");
    expect(body.drill_next_page).toBe(ENG_A);

    const del = await SELF.fetch("https://x/api/drill-teams/engineering/members/UDRILLAPI01", { method: "DELETE", headers: { Cookie: c } });
    expect(del.status).toBe(200);
    expect((await resolveDrillTeams(E)).find((t) => t.key === "engineering")!.members).toEqual([ENG_A, ENG_B]);
  });
});
