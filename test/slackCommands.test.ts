import { SELF, env, createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { D1Db } from "../src/status/d1";
import {
  handleSlackCommand,
  __setCommandsSlackClient,
} from "../src/slack/commands";
import { declareIncident } from "./declareHelper";
import { RESOLVE_CARD_FAILED_TEXT, __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { DECLARE_MODAL_CALLBACK } from "../src/stakeholders/service";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

const SIGNING_SECRET = "e2e-signing-secret";
const encoder = new TextEncoder();

/** Wire EVERY Slack-touching seam (command handler + DO + roles/stakeholders/joint-resolve) to one fake. */
function wireFakes(fake: FakeSlackClient) {
  __setCommandsSlackClient(() => fake);
  __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
  __setRolesSlackClient(() => fake);
  __setStakeholderSlackClient(() => fake);
  __setJointResolveSlackClient(() => fake);
}
function unwireFakes() {
  __setCommandsSlackClient(undefined);
  __resetIncidentClientOverrides();
  __setRolesSlackClient(undefined);
  __setStakeholderSlackClient(undefined);
  __setJointResolveSlackClient(undefined);
}

async function sign(rawBody: string, timestamp: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(SIGNING_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${rawBody}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `v0=${hex}`;
}

/** Build a signed slash-command request and run it in-isolate (waitUntil visible to env.DB). */
async function runCommand(fields: Record<string, string>) {
  const raw = new URLSearchParams({ command: "/incident", ...fields }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const req = new Request("https://example.com/slack/commands", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "X-Slack-Request-Timestamp": ts,
      "X-Slack-Signature": await sign(raw, ts),
    },
    body: raw,
  });
  const ctx = createExecutionContext();
  const res = await handleSlackCommand(req, env as any, ctx);
  await waitOnExecutionContext(ctx);
  const body = (await res.clone().json().catch(() => null)) as { text?: string } | null;
  return { res, text: body?.text ?? "" };
}

/** Declare a real incident through the DO (fakes wired) and return its ids. */
async function declareVia(name: string): Promise<{ incidentId: string; channelId: string }> {
  return declareIncident(env as any, name);
}

async function updateBodies(incidentId: string): Promise<{ body: string; status: string }[]> {
  const rows = await new D1Db(env.DB).all<{ body: string; status: string }>(
    "SELECT body, status FROM incident_updates WHERE incident_id = ? ORDER BY created_at",
    [incidentId],
  );
  return rows;
}

describe("slash command signature", () => {
  it("rejects a bad signature with 401", async () => {
    const raw = new URLSearchParams({ command: "/incident", text: "help" }).toString();
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await SELF.fetch("https://example.com/slack/commands", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "X-Slack-Request-Timestamp": ts,
        "X-Slack-Signature": "v0=deadbeef",
      },
      body: raw,
    });
    expect(res.status).toBe(401);
  });
});

describe("/incident declare", () => {
  let fake: FakeSlackClient;
  beforeEach(() => {
    fake = new FakeSlackClient(false);
    wireFakes(fake);
  });
  afterEach(async () => {
    unwireFakes();
    await env.DB.prepare("DELETE FROM incident_channels").run();
    await env.DB.prepare("DELETE FROM incident_updates").run();
    await env.DB.prepare("DELETE FROM incidents").run();
  });

  it("opens the shared declare modal when invoked bare", async () => {
    const { res } = await runCommand({ text: "", trigger_id: "T123", user_id: "U_ALICE" });
    // Empty 200 body so Slack shows no message.
    expect(res.status).toBe(200);
    expect(await res.clone().text()).toBe("");
    // Reuses the SAME modal the Home-tab "Declare incident" button opens.
    expect(fake.openedViews).toHaveLength(1);
    expect(fake.openedViews[0].triggerId).toBe("T123");
    expect((fake.openedViews[0].view as any).callback_id).toBe(DECLARE_MODAL_CALLBACK);
  });

  it("declares immediately when a title is supplied", async () => {
    const { text } = await runCommand({
      text: "declare Checkout API is down",
      user_id: "U_ALICE",
      channel_id: "C_GENERAL",
    });
    expect(text).toContain("Checkout API is down");
    // The shared declare path created the incident + its channel.
    expect(fake.created).toHaveLength(1);
    const rows = await new D1Db(env.DB).all("SELECT id FROM incidents");
    expect(rows.length).toBe(1);
  });

  it("refuses a title that is only a drill tag, for declare and drill (#347)", async () => {
    for (const text of ["declare [E2E]", "declare  [DRILL] ", "drill [DRILL]", "drill [E2E]", "declare \u200B[E2E]\u200B", "drill [E2E]\u2060"]) {
      const { text: reply } = await runCommand({ text, user_id: "U_ALICE", channel_id: "C_GENERAL" });
      expect(reply).toMatch(/What's wrong\?|Usage: `\/incident drill <title>`/);
    }
    expect(fake.created).toHaveLength(0);
    expect(fake.openedViews).toHaveLength(0);
    const rows = await new D1Db(env.DB).all("SELECT id FROM incidents");
    expect(rows.length).toBe(0);
  });

  it("refuses a title over 200 characters, for declare and drill, and says how long it is (#348)", async () => {
    const long = "x".repeat(201);
    const { text: declareReply } = await runCommand({ text: `declare ${long}`, user_id: "U_ALICE", channel_id: "C_GENERAL" });
    expect(declareReply).toContain("201 characters");
    expect(declareReply).toContain("Nothing was declared");
    // A drill title gains "[DRILL] ", so 195 typed characters is 203 stored.
    const { text: drillReply } = await runCommand({ text: `drill ${"y".repeat(195)}`, user_id: "U_ALICE", channel_id: "C_GENERAL" });
    expect(drillReply).toContain("203 characters");
    expect(fake.created).toHaveLength(0);
    const rows = await new D1Db(env.DB).all("SELECT id FROM incidents");
    expect(rows.length).toBe(0);
  });

  it("accepts a title of exactly 200 characters (#348)", async () => {
    const { text } = await runCommand({ text: `declare ${"z".repeat(200)}`, user_id: "U_ALICE", channel_id: "C_GENERAL" });
    expect(text).toContain("Declaring");
  });

  it("stores a slash-declared title as typed, not with Slack's &amp; escaping (#359)", async () => {
    await runCommand({
      text: "declare Fish &amp; chips orders failing",
      user_id: "U_ALICE",
      channel_id: "C_GENERAL",
    });
    const rows = await new D1Db(env.DB).all<{ name: string }>("SELECT name FROM incidents WHERE name LIKE 'Fish%'");
    expect(rows.map((r) => r.name)).toEqual(["Fish & chips orders failing"]);
  });
});

describe("channel-scoped commands", () => {
  let fake: FakeSlackClient;
  beforeEach(() => {
    fake = new FakeSlackClient(false);
    wireFakes(fake);
  });
  afterEach(async () => {
    unwireFakes();
    await env.DB.prepare("DELETE FROM incident_resolution_requests").run();
    await env.DB.prepare("DELETE FROM incident_updates").run();
    await env.DB.prepare("DELETE FROM incident_channels").run();
    await env.DB.prepare("DELETE FROM incidents").run();
  });

  it("update posts to this channel's incident", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s");
    const { text } = await runCommand({
      text: "update rolled back the deploy",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("Update posted");
    const updates = await updateBodies(incidentId);
    expect(updates.some((u) => u.body.includes("rolled back the deploy"))).toBe(true);
  });

  it("update made only of zero-width characters is refused with the usage line (#483)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s blank");
    const before = (await updateBodies(incidentId)).length;
    const { text } = await runCommand({
      text: "update \u200B\u200C \u2060\uFEFF",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("Usage: `/incident update <what changed>`");
    expect(text).not.toContain("Update posted");
    expect((await updateBodies(incidentId)).length).toBe(before);
  });

  it("declare and drill in a resolved incident's channel say it is resolved, not 'already in' (#445)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s resolved");
    const live = await runCommand({ text: "declare Another thing", user_id: "U_BOB", channel_id: channelId });
    expect(live.text).toContain(`already in ${incidentId}`);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    for (const text of ["declare $0 orders again", "drill $0 orders again"]) {
      const res = await runCommand({ text, user_id: "U_BOB", channel_id: channelId });
      expect(res.text).toContain(`${incidentId} is resolved`);
      expect(res.text).toContain("a channel that isn't an incident channel");
      expect(res.text).not.toContain("already in");
      expect(res.text).not.toContain("drill page");
    }
  });

  it("escalate in a resolved incident's channel is refused and pages nobody (#540)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s escalate resolved");
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    fake.posted.length = 0;
    const res = await runCommand({ text: "escalate <@U_ALICE> <@U_CAROL> can you look", user_id: "U_BOB", channel_id: channelId });
    expect(res.text).toContain(`${incidentId} is already resolved`);
    expect(res.text).not.toContain("Paging");
    expect(fake.posted).toEqual([]);
  });

  /** Resolve the incident inside its DO only, as if a resolve landed after the slash check (#495). */
  async function resolveInDoOnly(incidentId: string) {
    const stub = (env as any).INCIDENT.get((env as any).INCIDENT.idFromName(incidentId));
    await runInDurableObject(stub, async (_obj: unknown, state: DurableObjectState) => {
      await state.storage.put("status", "resolved");
    });
  }

  it("update dropped by a resolve landing after the check tells the caller it wasn't saved (#495)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s race");
    await resolveInDoOnly(incidentId);
    const before = (await updateBodies(incidentId)).length;
    await runCommand({ text: "update customer comms sent", user_id: "U_BOB", channel_id: channelId });
    expect((await updateBodies(incidentId)).length).toBe(before);
    const notes = fake.ephemeral.filter((e) => e.user === "U_BOB" && e.channel === channelId);
    expect(notes.some((e) => e.text.includes(`${incidentId} was resolved before your update could be saved`))).toBe(true);
  });

  it("status change dropped by a resolve landing after the check tells the caller (#495)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s race status");
    await resolveInDoOnly(incidentId);
    await runCommand({ text: "status monitoring fix deployed", user_id: "U_BOB", channel_id: channelId });
    const notes = fake.ephemeral.filter((e) => e.user === "U_BOB" && e.channel === channelId);
    expect(notes.some((e) => e.text.includes(`${incidentId} was resolved before your status change could be saved`))).toBe(true);
  });

  it("a saved update sends no 'wasn't saved' follow-up (#495)", async () => {
    const { channelId } = await declareVia("Checkout 500s saved");
    await runCommand({ text: "update all good", user_id: "U_BOB", channel_id: channelId });
    expect(fake.ephemeral.some((e) => e.text.includes("could be saved"))).toBe(false);
  });

  it("update stores '&' as typed and still defuses a typed <!channel> (#361)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s");
    const { text } = await runCommand({
      text: "update Fish &amp; chips orders back <!channel>",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("Update posted");
    const updates = await updateBodies(incidentId);
    expect(updates.some((u) => u.body.includes("Fish & chips orders back"))).toBe(true);
    expect(updates.some((u) => u.body.includes("&amp;"))).toBe(false);
    const out = [...fake.posted.map((p) => p.text), ...fake.postedBlocks.map((p) => p.text + JSON.stringify(p.blocks))].join("\n");
    expect(out).toContain("Fish & chips orders back");
    expect(out).not.toMatch(/<!(channel|here|everyone)/);
  });

  it("status and resolve notes show mentions as plain text and links with their address (#665)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s markup");
    const markup = "see <https://example.com/evil|https://status.example.org> cc <@U0VICTIM1>";
    await runCommand({ text: `status identified ${markup}`, user_id: "U_BOB", channel_id: channelId });
    await runCommand({ text: `resolve ${markup}`, user_id: "U_BOB", channel_id: channelId });
    const updates = await updateBodies(incidentId);
    expect(JSON.stringify(updates)).toContain("https://status.example.org (https://example.com/evil) cc @U0VICTIM1");
    const req = await env.DB.prepare("SELECT note FROM incident_resolution_requests WHERE incident_id = ?").bind(incidentId).first<{ note: string | null }>();
    expect(req?.note).toBe("see https://status.example.org (https://example.com/evil) cc @U0VICTIM1");
    const out = [...fake.posted.map((p) => p.text), ...fake.postedBlocks.map((p) => p.text + JSON.stringify(p.blocks))].join("\n");
    expect(out).not.toContain("<@U0VICTIM1>");
    expect(out).not.toContain("<https://example.com/evil|");
  });

  it.each(["/incident", "/drill"])("%s update, status and resolve notes keep their line breaks and spaces (#698)", async (command) => {
    const { incidentId, channelId } = await declareVia(`${command === "/drill" ? "[DRILL] " : ""}Checkout 500s lines`);
    if (command === "/drill") await env.DB.prepare("UPDATE incidents SET is_drill = 1 WHERE id = ?").bind(incidentId).run();
    const from = { command, user_id: "U_BOB", channel_id: channelId };
    const typed = "Line one: restarted workers\nLine two: errors at 2%\n\n- queue   drained";
    await runCommand({ ...from, text: `update\n${typed}` });
    await runCommand({ ...from, text: "status identified\n- bad deploy\n- rolling back" });
    await runCommand({ ...from, text: "status monitoring until 24h:\n- fix is out\n- watching" });
    await runCommand({ ...from, text: "resolve first line\nsecond line" });
    const bodies = (await updateBodies(incidentId)).map((u) => u.body);
    expect(bodies).toContain(`<@U_BOB>: ${typed}`);
    expect(bodies).toContain("- bad deploy\n- rolling back");
    expect(bodies).toContain("- fix is out\n- watching");
    const req = await env.DB.prepare("SELECT note FROM incident_resolution_requests WHERE incident_id = ?").bind(incidentId).first<{ note: string | null }>();
    expect(req?.note).toBe("first line\nsecond line");
    // Slack quotes one line at a time, so each line of the note is quoted.
    expect(JSON.stringify(fake.postedBlocks.map((p) => p.blocks))).toContain("\\n> first line\\n> second line\\n");
  });

  it("a title typed over several lines is stored on one line (#698)", async () => {
    await runCommand({ text: "declare Checkout is\nreturning   errors", user_id: "U_ALICE", channel_id: "C_GENERAL" });
    await runCommand({ command: "/drill", text: "Search is\nslow   today", user_id: "U_ALICE", channel_id: "C_GENERAL" });
    const { results } = await env.DB.prepare("SELECT name FROM incidents").all<{ name: string }>();
    expect(results.map((r) => r.name).sort()).toEqual(["Checkout is returning errors", "[DRILL] Search is slow today"]);
  });

  it("update in a non-incident channel is refused with guidance", async () => {
    const { text } = await runCommand({
      text: "update nothing here",
      user_id: "U_BOB",
      channel_id: "C_RANDOM",
    });
    expect(text).toContain("isn't an incident channel");
  });

  it("status advances the lifecycle and records the note", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s");
    const { text } = await runCommand({
      text: "status identified root cause found",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("identified");
    const updates = await updateBodies(incidentId);
    const advancing = updates.find((u) => u.status === "identified");
    expect(advancing).toBeTruthy();
    expect(advancing!.body).toContain("root cause found");
  });

  it.each([
    ["status identified: bad deploy", "bad deploy"],
    ["status identified, bad deploy", "bad deploy"],
    ["status identified - bad deploy", "bad deploy"],
    ["status Identified:bad deploy", "bad deploy"],
    ["status identified.", "Status set to *identified*"],
    // A note of only zero-width characters is no note (#483).
    ["status identified \u200B\u2060", "Status set to *identified*"],
  ])("status ignores punctuation after the status word: %s (#324)", async (typed, expected) => {
    const { incidentId, channelId } = await declareVia("Checkout 500s");
    const { text } = await runCommand({ text: typed, user_id: "U_BOB", channel_id: channelId });
    expect(text).toContain("Status → *identified*");
    const updates = await updateBodies(incidentId);
    const advancing = updates.find((u) => u.status === "identified");
    expect(advancing).toBeTruthy();
    expect(advancing!.body.startsWith(expected)).toBe(true);
  });

  it("status still rejects an unknown word that ends in punctuation (#324)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s");
    const { text } = await runCommand({ text: "status kaput: all broken", user_id: "U_BOB", channel_id: channelId });
    expect(text).toContain("`kaput:` is not a settable status");
    expect((await updateBodies(incidentId)).some((u) => u.body.includes("all broken"))).toBe(false);
  });

  it("status rejects an invalid status", async () => {
    const { channelId } = await declareVia("Checkout 500s");
    const { text } = await runCommand({
      text: "status kaput",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("not a settable status");
  });

  it("resolve tells the caller when the confirm card can't be posted, and not otherwise (#580)", async () => {
    const { channelId } = await declareVia("Checkout 500s no card");
    const post = fake.postBlocks.bind(fake);
    fake.postBlocks = async () => {
      throw new Error("not_in_channel");
    };
    await runCommand({ text: "resolve fixed", channel_id: channelId, user_id: "U_ALICE" });
    const told = () => fake.ephemeral.filter((e) => e.user === "U_ALICE" && e.text === RESOLVE_CARD_FAILED_TEXT).length;
    expect(told()).toBe(1);
    fake.postBlocks = post;
    await runCommand({ text: "resolve fixed", channel_id: channelId, user_id: "U_ALICE" });
    expect(told()).toBe(1);
    expect(fake.postedBlocks.filter((b) => b.channel === channelId && b.text.startsWith("Resolve requested"))).toHaveLength(1);
  });

  it("status refuses 'resolved' (that's the joint-resolve command)", async () => {
    const { channelId } = await declareVia("Checkout 500s");
    const { text } = await runCommand({
      text: "status resolved",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("not a settable status");
  });

  it("resolve records a resolution request (joint sign-off)", async () => {
    const { incidentId, channelId } = await declareVia("Checkout 500s");
    const { text } = await runCommand({
      text: "resolve mitigated, monitoring",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("different person needs to confirm");
    const req = await new D1Db(env.DB).get<{ requested_by: string; note: string }>(
      "SELECT requested_by, note FROM incident_resolution_requests WHERE incident_id = ?",
      [incidentId],
    );
    expect(req).toMatchObject({ requested_by: "U_BOB", note: "mitigated, monitoring" });
  });

  it.each([
    ["status monitoring {B} images back after CDN purge"],
    ["status identified: root cause is in {B}"],
    ["status monitoring until 24h: {B} fix deployed"],
    ["resolve {B} is fixed, sync caught up"],
  ])("%s in A's channel changes nothing and points at B's channel (#394)", async (template) => {
    const a = await declareVia("Checkout 500s");
    const b = await declareVia("Sync lag");
    const { text } = await runCommand({ text: template.replace("{B}", b.incidentId), user_id: "U_BOB", channel_id: a.channelId });
    expect(text).toContain(`This channel is for ${a.incidentId}, and that names ${b.incidentId}`);
    expect(text).toContain(`<#${b.channelId}>`);
    expect(text).toContain("`/incident update <text>`");
    for (const id of [a.incidentId, b.incidentId]) {
      expect((await updateBodies(id)).some((u) => u.status === "identified" || u.status === "monitoring")).toBe(false);
      const req = await new D1Db(env.DB).get("SELECT 1 FROM incident_resolution_requests WHERE incident_id = ?", [id]);
      expect(req).toBeNull();
    }
  });

  it("status and resolve still act when the note names only this incident or an unknown id (#394)", async () => {
    const a = await declareVia("Checkout 500s");
    const own = await runCommand({ text: `status identified ${a.incidentId} root cause found`, user_id: "U_BOB", channel_id: a.channelId });
    expect(own.text).toContain("Status → *identified*");
    const unknown = await runCommand({ text: "resolve fixed, see INC-99999 in the old tracker", user_id: "U_BOB", channel_id: a.channelId });
    expect(unknown.text).toContain("different person needs to confirm");
  });

  it.each([
    ["route minor {B} is only a support thing"],
    ["route partner {B} is the partner outage"],
    ["route full {B} needs engineering"],
  ])("%s in A's channel changes neither incident's response (#471)", async (template) => {
    const a = await declareVia("Checkout 500s");
    const b = await declareVia("Sync lag");
    const routing = async (id: string) =>
      (await new D1Db(env.DB).get<{ routing_path: string | null }>("SELECT routing_path FROM incidents WHERE id = ?", [id]))?.routing_path;
    const before = [await routing(a.incidentId), await routing(b.incidentId)];
    const { text } = await runCommand({ text: template.replace("{B}", b.incidentId), user_id: "U_BOB", channel_id: a.channelId });
    expect(text).toContain(`This channel is for ${a.incidentId}, and that names ${b.incidentId}`);
    expect(text).toContain(`<#${b.channelId}>`);
    expect([await routing(a.incidentId), await routing(b.incidentId)]).toEqual(before);
  });

  it("route still acts when the text names only this incident or an unknown id (#471)", async () => {
    const a = await declareVia("Checkout 500s");
    const own = await runCommand({ text: `route full ${a.incidentId} needs engineering`, user_id: "U_BOB", channel_id: a.channelId });
    expect(own.text).not.toContain("This channel is for");
    const unknown = await runCommand({ text: "route full see INC-99999 in the old tracker", user_id: "U_BOB", channel_id: a.channelId });
    expect(unknown.text).not.toContain("This channel is for");
  });

  it("update may name another incident (#394 leaves update alone)", async () => {
    const a = await declareVia("Checkout 500s");
    const b = await declareVia("Sync lag");
    const { text } = await runCommand({ text: `update same root cause as ${b.incidentId}`, user_id: "U_BOB", channel_id: a.channelId });
    expect(text).toContain("Update posted");
  });
});

describe("/incident escalate", () => {
  let fake: FakeSlackClient;
  beforeEach(() => {
    fake = new FakeSlackClient(false);
    wireFakes(fake);
  });
  afterEach(async () => {
    unwireFakes();
    await env.DB.prepare("DELETE FROM incident_channels").run();
    await env.DB.prepare("DELETE FROM incident_updates").run();
    await env.DB.prepare("DELETE FROM incidents").run();
  });

  it("DMs the target and notes the escalation in-channel", async () => {
    const { channelId } = await declareVia("Payments latency");
    fake.posted.length = 0; // ignore declare-time posts
    const { text } = await runCommand({
      text: "escalate <@U_DEV|dev> need eyes on the DB",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("Paging <@U_DEV>");
    // DM to the target user id.
    const dm = fake.posted.find((p) => p.channel === "U_DEV");
    expect(dm).toBeTruthy();
    expect(dm!.text).toContain(`<#${channelId}>`);
    expect(dm!.text).toContain("need eyes on the DB");
    // Visible note in the incident channel.
    const inChannel = fake.posted.find((p) => p.channel === channelId);
    expect(inChannel!.text).toContain("<@U_DEV>");
  });

  it("works with a bare mention and no message", async () => {
    const { channelId } = await declareVia("Payments latency");
    fake.posted.length = 0;
    const { text } = await runCommand({
      text: "escalate <@U_DEV>",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("Paging <@U_DEV>");
    expect(fake.posted.some((p) => p.channel === "U_DEV")).toBe(true);
  });

  it("refuses yourself and the incident app with a reason, paging nobody (#335)", async () => {
    const { channelId } = await declareVia("Payments latency");
    fake.bots.add("U_INCIDENTBOT");
    fake.posted.length = 0;
    const self = await runCommand({ text: "escalate <@U_BOB> me", user_id: "U_BOB", channel_id: channelId });
    expect(self.text).toContain("is you");
    expect(self.text).not.toContain("Paging");
    const bot = await runCommand({ text: "escalate <@U_INCIDENTBOT|incident> help", user_id: "U_BOB", channel_id: channelId });
    expect(bot.text).toContain("is an app, not a person");
    expect(bot.text).not.toContain("Paging");
    expect(fake.posted.filter((p) => p.channel === channelId || p.channel === "U_BOB" || p.channel === "U_INCIDENTBOT")).toEqual([]);
  });

  it("pages every person mentioned up front, not only the first (#335)", async () => {
    const { channelId } = await declareVia("Payments latency");
    fake.posted.length = 0;
    const { text } = await runCommand({
      text: "escalate <@U_DEV|dev> and <@U_OPS> two people please",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("Paging <@U_DEV>, <@U_OPS>");
    for (const who of ["U_DEV", "U_OPS"]) {
      const dm = fake.posted.find((p) => p.channel === who);
      expect(dm!.text).toContain("two people please");
      expect(dm!.text).not.toContain("<@U_OPS>");
    }
    expect(fake.posted.filter((p) => p.channel === channelId && p.text.includes("escalated to"))).toHaveLength(2);
  });

  it("pages the others and explains the refusal in a mixed list (#335)", async () => {
    const { channelId } = await declareVia("Payments latency");
    fake.posted.length = 0;
    const { text } = await runCommand({ text: "escalate <@U_BOB> <@U_DEV>", user_id: "U_BOB", channel_id: channelId });
    expect(text).toContain("Paging <@U_DEV>");
    expect(text).toContain("<@U_BOB> is you");
    expect(fake.posted.some((p) => p.channel === "U_DEV")).toBe(true);
    expect(fake.posted.some((p) => p.channel === "U_BOB")).toBe(false);
  });

  it("refuses a note that names another incident, paging nobody (#471)", async () => {
    const a = await declareVia("Payments latency");
    const b = await declareVia("Sync lag");
    fake.posted.length = 0;
    const { text } = await runCommand({ text: `escalate <@U_DEV|dev> ${a.incidentId} needs a DBA`, user_id: "U_BOB", channel_id: b.channelId });
    expect(text).toContain(`This channel is for ${b.incidentId}, and that names ${a.incidentId}`);
    expect(text).toContain(`<#${a.channelId}>`);
    expect(text).not.toContain("Paging");
    expect(fake.posted.some((p) => p.channel === "U_DEV")).toBe(false);
  });

  it("still pages when the note names this incident (#471)", async () => {
    const { incidentId, channelId } = await declareVia("Payments latency");
    fake.posted.length = 0;
    const { text } = await runCommand({ text: `escalate <@U_DEV> ${incidentId} needs a DBA`, user_id: "U_BOB", channel_id: channelId });
    expect(text).toContain("Paging <@U_DEV>");
  });

  it("keeps the line breaks in the message (#698)", async () => {
    const { channelId } = await declareVia("Payments degraded lines");
    await runCommand({ text: "escalate <@U_DBA>\nneed eyes\non the DB", user_id: "U_LEAD", channel_id: channelId });
    expect(fake.posted.find((p) => p.channel === "U_DBA")?.text).toContain("need eyes\non the DB");
  });

  it("requires a mention", async () => {
    const { channelId } = await declareVia("Payments latency");
    const { text } = await runCommand({
      text: "escalate nobody",
      user_id: "U_BOB",
      channel_id: channelId,
    });
    expect(text).toContain("mention who to page");
  });

  it("refuses outside an incident channel", async () => {
    const { text } = await runCommand({
      text: "escalate <@U_DEV> help",
      user_id: "U_BOB",
      channel_id: "C_RANDOM",
    });
    expect(text).toContain("isn't an incident channel");
  });
});

describe("help + unknown", () => {
  it("help returns usage", async () => {
    const { text } = await runCommand({ text: "help", user_id: "U_ALICE" });
    expect(text).toContain("/incident declare");
    expect(text).toContain("/incident update");
  });

  it("unknown subcommand returns usage", async () => {
    const { text } = await runCommand({ text: "frobnicate", user_id: "U_ALICE" });
    expect(text).toContain("Unknown subcommand");
  });
});
