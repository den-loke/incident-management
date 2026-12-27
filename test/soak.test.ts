import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SOAK_EXTEND_ACTION,
  SOAK_MAX_MS,
  SOAK_MIN_MS,
  extendSoak,
  isUnreadableSoak,
  isUnreadableSoakMention,
  parseSoakMention,
  parseSoakNote,
  soakDurationLabel,
  soakLine,
} from "../src/incidents/soak";
import { postIncidentUpdate, statusChangeNotice } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { applyIntent, ruleClassify } from "../src/incidents/intent";
import { sweepStakeholderReminders, __setReminderSlackClient } from "../src/incidents/reminders";
import { dashboardBlocks, __setDashboardSlackClient } from "../src/incidents/dashboard";
import { CONTROL_RESOLVE_ACTION, STATUS_MODAL_CALLBACK } from "../src/incidents/controls";
import { handleSlackCommand, __setCommandsSlackClient } from "../src/slack/commands";
import { __setJointResolveSlackClient, confirmResolve, requestResolve } from "../src/incidents/jointResolve";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import { __setControlsSlackClient } from "../src/incidents/controls";
import { __setRouterSlackClient } from "../src/slack/eventRouter";

const H = 60 * 60_000;
const SIGNING_SECRET = "e2e-signing-secret";

async function sign(rawBody: string, timestamp: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${timestamp}:${rawBody}`));
  return `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function runCommand(fields: Record<string, string>): Promise<string> {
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
  return ((await res.json().catch(() => null)) as { text?: string } | null)?.text ?? "";
}

/** A signed click on a button in the incident channel. */
async function click(channel: string, user: string, actionId: string): Promise<Response> {
  const payload = {
    type: "block_actions",
    user: { id: user },
    channel: { id: channel },
    trigger_id: "trig_soak",
    container: { type: "message", message_ts: "1.1", channel_id: channel },
    actions: [{ action_id: actionId }],
  };
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const ctx = createExecutionContext();
  const res = await handleSlackInteractivity(
    new Request("https://example.com/slack/interactivity", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "X-Slack-Request-Timestamp": ts,
        "X-Slack-Signature": await sign(raw, ts),
      },
      body: raw,
    }),
    env as any,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** A signed Change status modal submission. */
async function submitStatus(incidentId: string, status: string, note?: string): Promise<Response> {
  const payload = {
    type: "view_submission",
    user: { id: "U_SOAK" },
    view: {
      callback_id: STATUS_MODAL_CALLBACK,
      private_metadata: incidentId,
      state: {
        values: {
          s_sel_b: { s_sel_a: { selected_option: { value: status } } },
          s_note_b: { s_note_a: { value: note ?? null } },
        },
      },
    },
  };
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const ctx = createExecutionContext();
  const res = await handleSlackInteractivity(
    new Request("https://example.com/slack/interactivity", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "X-Slack-Request-Timestamp": ts,
        "X-Slack-Signature": await sign(raw, ts),
      },
      body: raw,
    }),
    env as any,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function soakRow(id: string) {
  return env.DB.prepare(
    "SELECT status, monitoring_until, soak_prompted_at, last_reminded_at FROM incidents WHERE id = ?",
  )
    .bind(id)
    .first<{ status: string; monitoring_until: string | null; soak_prompted_at: string | null; last_reminded_at: string | null }>();
}

describe("monitoring soak: parsing (#280)", () => {
  it("reads a check-back phrase at the start of a Monitoring note", () => {
    expect(parseSoakNote("until 24h: fix deployed")).toEqual({ durationMs: 24 * H, rest: "fix deployed" });
    expect(parseSoakNote("for 2 days, watching error rate")).toEqual({ durationMs: 48 * H, rest: "watching error rate" });
    expect(parseSoakNote("until 90 min")).toEqual({ durationMs: 90 * 60_000, rest: "" });
    expect(parseSoakNote("UNTIL 12 Hours - quiet so far")).toEqual({ durationMs: 12 * H, rest: "quiet so far" });
  });

  it("leaves an ordinary note alone", () => {
    expect(parseSoakNote("fix deployed, watching for 24h")).toBeUndefined();
    expect(parseSoakNote("until the vendor confirms")).toBeUndefined();
    expect(parseSoakNote("for 0h")).toBeUndefined();
    expect(parseSoakNote("")).toBeUndefined();
  });

  it("clamps to between 5 minutes and 7 days", () => {
    expect(parseSoakNote("until 1m")?.durationMs).toBe(SOAK_MIN_MS);
    expect(parseSoakNote("for 60 days")?.durationMs).toBe(SOAK_MAX_MS);
  });

  it("reads seconds and weeks, clamped to the same range (#454)", () => {
    expect(parseSoakNote("for 2 weeks: watching error rate")).toEqual({ durationMs: SOAK_MAX_MS, rest: "watching error rate" });
    expect(parseSoakNote("for 1w")?.durationMs).toBe(SOAK_MAX_MS);
    expect(parseSoakNote("for 30s, quick check")).toEqual({ durationMs: SOAK_MIN_MS, rest: "quick check" });
    expect(parseSoakNote("for 45 seconds: quick watch")).toEqual({ durationMs: SOAK_MIN_MS, rest: "quick watch" });
    expect(parseSoakNote("until 600 secs")?.durationMs).toBe(10 * 60_000);
    expect(parseSoakMention("set status to monitoring for 3 weeks: watching replication")).toEqual({
      durationMs: SOAK_MAX_MS,
      rest: "watching replication",
    });
  });

  it("flags a number-led 'for' phrase it can't read, but not an ordinary note (#454)", () => {
    for (const note of ["for 3 months: x", "for 2 fortnights", "for 1 year", "for 99999h: x", "for 0h"]) {
      expect(isUnreadableSoak(note)).toBe(true);
    }
    for (const note of ["for 3 customers, still checking", "for the record: fixed", "for 2 weeks: ok", "watching for 3 months"]) {
      expect(isUnreadableSoak(note)).toBe(false);
    }
    expect(isUnreadableSoakMention("set status to monitoring for 3 months: x")).toBe(true);
    expect(isUnreadableSoakMention("set status to monitoring until 99999d")).toBe(true);
    // Conversational wording to the bot still just sets the status.
    expect(isUnreadableSoakMention("set status to monitoring until the vendor confirms")).toBe(false);
    expect(isUnreadableSoakMention("set status to monitoring for 3 weeks")).toBe(false);
  });

  it("reads the phrase from a message to the bot", () => {
    expect(parseSoakMention("set status to monitoring until 24h: fix deployed")).toEqual({ durationMs: 24 * H, rest: "fix deployed" });
    expect(parseSoakMention("mark as monitoring")).toBeUndefined();
    expect(parseSoakMention("set status to identified for 24h")).toBeUndefined();
  });

  it("labels durations the way people say them", () => {
    expect(soakDurationLabel(24 * H)).toBe("24 h");
    expect(soakDurationLabel(48 * H)).toBe("2 d");
    expect(soakDurationLabel(12 * H)).toBe("12 h");
    expect(soakDurationLabel(90 * 60_000)).toBe("90 min");
  });

  it("says when it will check back in the status notice", () => {
    const text = statusChangeNotice("identified", "monitoring", "<@U1>", "fix deployed", 12 * H);
    expect(text).toContain("Status changed from Identified to *Monitoring* by <@U1>: fix deployed");
    expect(text).toContain("check back in 12 h: resolve, or extend");
    // No check-back, or not Monitoring: the notice is unchanged.
    expect(statusChangeNotice("identified", "monitoring", "<@U1>", "x")).not.toContain("check back");
    expect(statusChangeNotice("monitoring", "identified", "<@U1>", "x", 12 * H)).not.toContain("check back");
  });

  it("shows the soak on the pinned card", () => {
    const base = { incidentId: "INC-SOAK-CARD", name: "x", severity: "sev2", routingPath: "internal", holders: {} } as const;
    const future = new Date(Date.now() + H).toISOString();
    const past = new Date(Date.now() - H).toISOString();
    expect(JSON.stringify(dashboardBlocks({ ...base, status: "monitoring", monitoringUntil: future }))).toContain("Monitoring until");
    expect(JSON.stringify(dashboardBlocks({ ...base, status: "monitoring", monitoringUntil: past }))).toContain("Soak ended");
    expect(JSON.stringify(dashboardBlocks({ ...base, status: "monitoring" }))).not.toContain("Monitoring until");
    // A check-back time left over from an earlier Monitoring spell is not shown.
    expect(soakLine({ status: "identified", monitoring_until: future })).toBeUndefined();
  });
});

describe("monitoring soak: end to end (#280)", () => {
  let fake: FakeSlackClient;
  const wipe = async () => {
    for (const t of ["incident_resolution_requests", "incident_roles", "incident_updates", "incident_channels", "incidents"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  };
  beforeEach(async () => {
    fake = new FakeSlackClient(false);
    __setCommandsSlackClient(() => fake);
    __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
    __setRolesSlackClient(() => fake);
    __setStakeholderSlackClient(() => fake);
    __setJointResolveSlackClient(() => fake);
    __setDeclareSlackClient(() => fake);
    __setDashboardSlackClient(() => fake);
    __setReminderSlackClient(() => fake);
    __setControlsSlackClient(() => fake);
    __setRouterSlackClient(() => fake);
    await wipe();
  });
  afterEach(async () => {
    __setCommandsSlackClient(undefined);
    __resetIncidentClientOverrides();
    __setRolesSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    __setJointResolveSlackClient(undefined);
    __setDeclareSlackClient(undefined);
    __setDashboardSlackClient(undefined);
    __setReminderSlackClient(undefined);
    __setControlsSlackClient(undefined);
    __setRouterSlackClient(undefined);
    await wipe();
  });

  it("/incident status monitoring until 24h starts a soak and keeps the phrase out of the note", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak slash");
    const before = Date.now();
    const text = await runCommand({ text: "status monitoring until 24h: fix deployed", user_id: "U_BOB", channel_id: channelId });
    expect(text).toContain("check back in 24 h");

    const row = await soakRow(incidentId);
    expect(row?.status).toBe("monitoring");
    const until = Date.parse(row!.monitoring_until!);
    expect(until).toBeGreaterThanOrEqual(before + 24 * H);
    expect(until).toBeLessThan(Date.now() + 24 * H + 1000);

    const update = await env.DB.prepare(
      "SELECT body FROM incident_updates WHERE incident_id = ? AND status = 'monitoring'",
    ).bind(incidentId).first<{ body: string }>();
    expect(update?.body).toContain("fix deployed");
    expect(update?.body).not.toContain("until 24h");
    expect(fake.posted.some((p) => p.text.includes("check back in 24 h"))).toBe(true);
    // The pinned card was redrawn with the check-back time.
    expect(JSON.stringify(fake.updated.at(-1)?.blocks ?? fake.postedBlocks.at(-1)?.blocks)).toContain("Monitoring until");
  });

  it("an unreadable 'until' phrase is refused and leaves the status alone (#332)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak unreadable");
    for (const phrase of ["until banana: x", "until 0h: zero", "until 99999d: forever", "until tomorrow: y", "until 3x: z"]) {
      const text = await runCommand({ text: `status monitoring ${phrase}`, user_id: "U_BOB", channel_id: channelId });
      expect(text).toContain("couldn't read");
      expect(text).toContain("not changed");
    }
    const row = await soakRow(incidentId);
    expect(row?.status).not.toBe("monitoring");
    expect(row?.monitoring_until).toBeNull();
    // Ordinary notes that don't start with "until" are untouched.
    await runCommand({ text: "status monitoring watching it until it settles", user_id: "U_BOB", channel_id: channelId });
    expect((await soakRow(incidentId))?.status).toBe("monitoring");
  });

  it("/incident status monitoring for 2 weeks starts the longest soak and says so (#454)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak weeks");
    const text = await runCommand({ text: "status monitoring for 2 weeks: watching error rate", user_id: "U_BOB", channel_id: channelId });
    expect(text).toContain("I'll check back in 7 d");
    const row = await soakRow(incidentId);
    expect(row?.status).toBe("monitoring");
    expect(Date.parse(row!.monitoring_until!) - Date.now()).toBeGreaterThan(7 * 24 * H - 5000);
    const update = await env.DB.prepare(
      "SELECT body FROM incident_updates WHERE incident_id = ? AND status = 'monitoring'",
    ).bind(incidentId).first<{ body: string }>();
    expect(update?.body).toContain("watching error rate");
    expect(update?.body).not.toContain("2 weeks");
  });

  it("/incident status monitoring for 30s starts the shortest soak (#454)", async () => {
    const { channelId } = await declareIncident(env as any, "Soak seconds");
    const text = await runCommand({ text: "status monitoring for 30s, quick check", user_id: "U_BOB", channel_id: channelId });
    expect(text).toContain("I'll check back in 5 min");
  });

  it("an unreadable 'for' phrase is refused, by slash and to the bot (#454)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak for unreadable");
    const text = await runCommand({ text: "status monitoring for 3 months: long watch", user_id: "U_BOB", channel_id: channelId });
    expect(text).toContain("couldn't read");
    const raw = "<@UBOT> set status to monitoring for 3 months: long watch";
    const outcome = await applyIntent(env as any, incidentId, channelId, "U_EVE", ruleClassify(raw), raw);
    expect(outcome).toEqual({ applied: "refused_soak" });
    expect(fake.ephemeral.some((e) => e.user === "U_EVE" && e.text.includes("couldn't read"))).toBe(true);
    expect((await soakRow(incidentId))?.status).not.toBe("monitoring");
  });

  it("the Change status modal's note starts a soak and keeps the phrase out of the note (#544)", async () => {
    for (const [note, ms, rest] of [
      ["until 24h: fix deployed", 24 * H, "fix deployed"],
      ["for 2 days, watching error rate", 48 * H, "watching error rate"],
      ["until 12h", 12 * H, "Status set to *monitoring* by <@U_SOAK>."],
    ] as const) {
      const { incidentId } = await declareIncident(env as any, `SOAK modal ${note}`);
      const before = Date.now();
      const res = await submitStatus(incidentId, "monitoring", note);
      expect(await res.text()).toBe("");
      const row = await soakRow(incidentId);
      expect(row?.status).toBe("monitoring");
      const until = Date.parse(row!.monitoring_until!);
      expect(until).toBeGreaterThanOrEqual(before + ms);
      expect(until).toBeLessThanOrEqual(Date.now() + ms);
      const upd = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND status = 'monitoring'")
        .bind(incidentId)
        .first<{ body: string }>();
      expect(upd?.body).toBe(rest);
    }
  });

  it("the Change status modal refuses an unreadable time and stays open (#544)", async () => {
    const { incidentId } = await declareIncident(env as any, "SOAK modal unreadable");
    for (const note of ["until banana", "for 3 months: x"]) {
      const res = await submitStatus(incidentId, "monitoring", note);
      expect(res.status).toBe(200);
      const ack = (await res.json()) as { response_action: string; errors: Record<string, string> };
      expect(ack.response_action).toBe("errors");
      expect(ack.errors.s_note_b).toContain("The status was not changed.");
      expect(await soakRow(incidentId)).toMatchObject({ status: "investigating", monitoring_until: null });
    }
  });

  it("the Change status modal leaves ordinary notes and other statuses alone (#544)", async () => {
    const { incidentId } = await declareIncident(env as any, "SOAK modal ordinary");
    for (const [status, note] of [["identified", "until banana"], ["monitoring", "for 3 customers, still checking"]] as const) {
      expect(await (await submitStatus(incidentId, status, note)).text()).toBe("");
      const upd = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND status = ?")
        .bind(incidentId, status)
        .first<{ body: string }>();
      expect(upd?.body).toBe(note);
    }
    expect((await soakRow(incidentId))?.monitoring_until).toBeNull();
  });

  it("a plain Monitoring status sets no check-back time", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak none");
    await runCommand({ text: "status monitoring fix deployed", user_id: "U_BOB", channel_id: channelId });
    const row = await soakRow(incidentId);
    expect(row?.status).toBe("monitoring");
    expect(row?.monitoring_until).toBeNull();
  });

  it("the same phrase works when said to the bot", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak mention");
    const raw = "<@UBOT> set status to monitoring for 12h: rollback done";
    const outcome = await applyIntent(env as any, incidentId, channelId, "U_EVE", ruleClassify(raw), raw);
    expect(outcome).toEqual({ applied: "status" });
    const row = await soakRow(incidentId);
    expect(Date.parse(row!.monitoring_until!) - Date.now()).toBeGreaterThan(12 * H - 5000);
    const update = await env.DB.prepare(
      "SELECT body FROM incident_updates WHERE incident_id = ? AND status = 'monitoring'",
    ).bind(incidentId).first<{ body: string }>();
    expect(update?.body).toContain("rollback done");
    expect(update?.body).not.toMatch(/for 12h/);
  });

  it("the phrase is found in what was typed even if the classifier drops it", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak dropped");
    const raw = "<@UBOT> set status to monitoring until 6h: cache warmed";
    await applyIntent(env as any, incidentId, channelId, "U_EVE", { action: "status", status: "monitoring", text: "cache warmed" }, raw);
    expect((await soakRow(incidentId))?.monitoring_until).not.toBeNull();
  });

  it("never sends a 'no update' reminder in Monitoring; back in Identified, the threshold counts from that change (#610)", async () => {
    const { incidentId } = await declareIncident(env as any, "Monitoring quiet");
    await env.DB.prepare("UPDATE incidents SET severity = 'sev1' WHERE id = ?").bind(incidentId).run();
    await postIncidentUpdate(env as any, incidentId, "fix deployed", "monitoring", { by: "<@U_BOB>" });
    fake.posted.length = 0;
    const t0 = Date.now();
    // Hours past the SEV1 15-minute threshold: nothing.
    for (const m of [16, 60, 240]) expect((await sweepStakeholderReminders(env as any, new Date(t0 + m * 60_000))).reminded).toBe(0);
    expect(fake.posted).toHaveLength(0);
    // Back to Identified: the normal SEV1 threshold runs from that change.
    await postIncidentUpdate(env as any, incidentId, "it came back", "identified", { by: "<@U_BOB>" });
    const back = Date.parse((await env.DB.prepare("SELECT last_updated_at FROM incidents WHERE id = ?").bind(incidentId).first<{ last_updated_at: string }>())!.last_updated_at);
    expect((await sweepStakeholderReminders(env as any, new Date(back + 10 * 60_000))).reminded).toBe(0);
    expect((await sweepStakeholderReminders(env as any, new Date(back + 16 * 60_000))).reminded).toBe(1);
    expect(fake.posted.at(-1)?.text).toContain("no update on this incident");
  });

  it("pauses update reminders during the soak, then asks once at the check-back time", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak sweep");
    await postIncidentUpdate(env as any, incidentId, "fix deployed", "monitoring", { by: "<@U_BOB>", soakMs: 24 * H });
    const until = Date.parse((await soakRow(incidentId))!.monitoring_until!);
    fake.posted.length = 0;
    fake.postedBlocks.length = 0;

    // Hours of quiet, far past the SEV2 15-minute threshold: nothing is posted.
    expect((await sweepStakeholderReminders(env as any, new Date(until - 23 * H))).reminded).toBe(0);
    expect((await sweepStakeholderReminders(env as any, new Date(until - 1000))).reminded).toBe(0);
    expect(fake.posted).toHaveLength(0);

    // The check-back time: one prompt with Request resolve and Extend 24h.
    expect((await sweepStakeholderReminders(env as any, new Date(until + 1000))).reminded).toBe(1);
    const prompt = fake.postedBlocks.find((b) => b.channel === channelId && b.text.includes("Soak ended"));
    expect(prompt).toBeTruthy();
    expect(prompt!.text).toContain("Resolve, or extend?");
    const ids = JSON.stringify(prompt!.blocks);
    expect(ids).toContain(CONTROL_RESOLVE_ACTION);
    expect(ids).toContain(SOAK_EXTEND_ACTION);

    // Never a second prompt; the next sweep a minute later posts nothing at all.
    const posts = fake.posted.length;
    expect((await sweepStakeholderReminders(env as any, new Date(until + 61_000))).reminded).toBe(0);
    expect(fake.posted).toHaveLength(posts);
    // Nobody answered: still in Monitoring, so no "no update" reminder follows (#610).
    expect((await sweepStakeholderReminders(env as any, new Date(until + 16 * 60_000))).reminded).toBe(0);
    expect((await sweepStakeholderReminders(env as any, new Date(until + 6 * H))).reminded).toBe(0);
    expect(fake.posted.some((p) => p.text.includes("no update on this incident"))).toBe(false);
    expect(fake.posted.filter((p) => p.text.includes("Soak ended"))).toHaveLength(1);
  });

  it("Extend 24h moves the check-back time and re-arms the prompt", async () => {
    const { incidentId } = await declareIncident(env as any, "Soak extend");
    await postIncidentUpdate(env as any, incidentId, "fix deployed", "monitoring", { by: "<@U_BOB>", soakMs: H });
    const until = Date.parse((await soakRow(incidentId))!.monitoring_until!);
    await sweepStakeholderReminders(env as any, new Date(until + 1000));
    expect((await soakRow(incidentId))?.soak_prompted_at).not.toBeNull();

    const now = new Date(until + 5 * 60_000);
    const out = await extendSoak(env as any, incidentId, now);
    expect(out).toEqual({ ok: true, until: new Date(now.getTime() + 24 * H).toISOString() });
    const row = await soakRow(incidentId);
    expect(row?.soak_prompted_at).toBeNull();

    // Quiet again until the new time, then one more prompt.
    fake.postedBlocks.length = 0;
    expect((await sweepStakeholderReminders(env as any, new Date(now.getTime() + 23 * H))).reminded).toBe(0);
    expect((await sweepStakeholderReminders(env as any, new Date(now.getTime() + 24 * H + 1000))).reminded).toBe(1);
    expect(fake.postedBlocks.filter((b) => b.text.includes("Soak ended"))).toHaveLength(1);
  });

  it("the prompt's buttons work from Slack: Extend 24h, then Request resolve", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak buttons");
    await postIncidentUpdate(env as any, incidentId, "fix deployed", "monitoring", { soakMs: H });
    await env.DB.prepare("UPDATE incidents SET monitoring_until = ?, soak_prompted_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 60_000).toISOString(), new Date().toISOString(), incidentId).run();

    const before = Date.now();
    expect((await click(channelId, "U_CARA", SOAK_EXTEND_ACTION)).status).toBe(200);
    const row = await soakRow(incidentId);
    expect(Date.parse(row!.monitoring_until!)).toBeGreaterThanOrEqual(before + 24 * H);
    expect(row?.soak_prompted_at).toBeNull();
    expect(fake.posted.some((p) => p.channel === channelId && p.text.includes("<@U_CARA> extended the soak"))).toBe(true);
    const audit = await env.DB.prepare(
      "SELECT actor FROM audit_log WHERE action = 'incident.soak_extend' AND target_id = ?",
    ).bind(incidentId).first<{ actor: string }>();
    expect(audit?.actor).toContain("U_CARA");

    // Request resolve is the existing two-person flow: it only opens a request.
    await click(channelId, "U_CARA", CONTROL_RESOLVE_ACTION);
    const req = await env.DB.prepare(
      "SELECT requested_by, confirmed_at FROM incident_resolution_requests WHERE incident_id = ?",
    ).bind(incidentId).first<{ requested_by: string; confirmed_at: string | null }>();
    expect(req?.requested_by).toBe("U_CARA");
    expect(req?.confirmed_at).toBeNull();
    expect((await soakRow(incidentId))?.status).toBe("monitoring");
  });

  it("Extend 24h on an incident that left Monitoring changes nothing and says why", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak stale button");
    await click(channelId, "U_CARA", SOAK_EXTEND_ACTION);
    expect((await soakRow(incidentId))?.monitoring_until).toBeNull();
    expect(fake.ephemeral.some((e) => e.user === "U_CARA" && e.text.includes("no soak to extend"))).toBe(true);
  });

  it("several clicks on one prompt extend once and the prompt loses its buttons (#333)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak triple click");
    await postIncidentUpdate(env as any, incidentId, "fix deployed", "monitoring", { soakMs: H });
    await env.DB.prepare("UPDATE incidents SET monitoring_until = ?, soak_prompted_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 60_000).toISOString(), new Date().toISOString(), incidentId).run();
    fake.posted.length = 0;
    fake.updated.length = 0;

    await Promise.all(["U_CARA", "U_DAN", "U_EVE"].map((u) => click(channelId, u, SOAK_EXTEND_ACTION)));
    expect(fake.posted.filter((p) => p.channel === channelId && p.text.includes("extended the soak"))).toHaveLength(1);
    const rewritten = fake.updated.filter((u) => u.channel === channelId && u.ts === "1.1");
    expect(rewritten).toHaveLength(1);
    expect(JSON.stringify(rewritten[0].blocks)).not.toContain(SOAK_EXTEND_ACTION);
    expect(JSON.stringify(rewritten[0].blocks)).toContain("Extended by");
    expect(fake.ephemeral.filter((e) => e.text.includes("already extended"))).toHaveLength(2);
  });

  it("an old prompt's Extend does not start a soak nobody set (#333)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "Soak stale prompt");
    await postIncidentUpdate(env as any, incidentId, "fix deployed", "monitoring", { soakMs: H });
    await postIncidentUpdate(env as any, incidentId, "errors are back", "investigating");
    await postIncidentUpdate(env as any, incidentId, "fix again", "monitoring");
    expect((await soakRow(incidentId))?.monitoring_until).toBeNull();
    fake.posted.length = 0;

    await click(channelId, "U_CARA", SOAK_EXTEND_ACTION);
    await click(channelId, "U_DAN", SOAK_EXTEND_ACTION);
    expect((await soakRow(incidentId))?.monitoring_until).toBeNull();
    expect(fake.posted.some((p) => p.text.includes("extended the soak"))).toBe(false);
    expect(fake.ephemeral.filter((e) => e.text.includes("no soak to extend"))).toHaveLength(2);
    // And not during a running soak either: only an ended, prompted one.
    await postIncidentUpdate(env as any, incidentId, "watching", "monitoring", { soakMs: H });
    expect(await extendSoak(env as any, incidentId)).toMatchObject({ ok: false, reason: "no_ended_soak" });
  });

  it("an extension can never reach past the longest soak", async () => {
    const { incidentId } = await declareIncident(env as any, "Soak cap");
    await postIncidentUpdate(env as any, incidentId, "x", "monitoring", { soakMs: SOAK_MAX_MS });
    await env.DB.prepare("UPDATE incidents SET soak_prompted_at = ? WHERE id = ?").bind(new Date().toISOString(), incidentId).run();
    const now = new Date();
    const out = await extendSoak(env as any, incidentId, now);
    expect(out.ok && Date.parse(out.until)).toBe(now.getTime() + SOAK_MAX_MS);
  });

  it("leaving Monitoring ends the soak, and a later extend is refused", async () => {
    const { incidentId } = await declareIncident(env as any, "Soak regress");
    await postIncidentUpdate(env as any, incidentId, "fix deployed", "monitoring", { soakMs: 24 * H });
    // A plain note, or Monitoring again with no time, keeps the soak running.
    await postIncidentUpdate(env as any, incidentId, "still quiet");
    await postIncidentUpdate(env as any, incidentId, "still quiet", "monitoring");
    expect((await soakRow(incidentId))?.monitoring_until).not.toBeNull();

    await postIncidentUpdate(env as any, incidentId, "errors are back", "identified");
    expect((await soakRow(incidentId))?.monitoring_until).toBeNull();
    expect(await extendSoak(env as any, incidentId)).toEqual({ ok: false, reason: "not_monitoring" });
    expect(await extendSoak(env as any, "INC-NOPE")).toEqual({ ok: false, reason: "not_found" });

    // Back to being chased like any other open incident.
    fake.posted.length = 0;
    expect((await sweepStakeholderReminders(env as any, new Date(Date.now() + 16 * 60_000))).reminded).toBe(1);
    expect(fake.posted.at(-1)?.text).toContain("no update on this incident");
  });

  it("the check-back time follows the test time scale", async () => {
    const scaled = { ...env, DEPLOYMENT_ENV: "test", TIME_SCALE: "60" } as any;
    const { incidentId } = await declareIncident(env as any, "Soak scaled");
    const before = Date.now();
    await postIncidentUpdate(scaled, incidentId, "x", "monitoring", { soakMs: 24 * H });
    const until = Date.parse((await soakRow(incidentId))!.monitoring_until!);
    expect(until - before).toBeGreaterThanOrEqual(24 * 60_000);
    expect(until - before).toBeLessThan(24 * 60_000 + 5000);
  });
  describe("the prompt loses its buttons however the soak is settled (#357)", () => {
    /** A soak that has ended and been prompted; returns the prompt's ts. */
    async function endedSoak(title: string): Promise<{ incidentId: string; channelId: string; promptTs: string }> {
      const { incidentId, channelId } = await declareIncident(env as any, title);
      await postIncidentUpdate(env as any, incidentId, "fix deployed", "monitoring", { by: "<@U_BOB>", soakMs: H });
      const until = Date.parse((await soakRow(incidentId))!.monitoring_until!);
      expect((await sweepStakeholderReminders(env as any, new Date(until + 1000))).reminded).toBe(1);
      const prompt = fake.postedBlocks.find((b) => b.channel === channelId && b.text.includes("Soak ended"));
      const stored = await env.DB.prepare("SELECT soak_prompt_ts FROM incidents WHERE id = ?")
        .bind(incidentId)
        .first<{ soak_prompt_ts: string | null }>();
      expect(stored?.soak_prompt_ts).toBe(prompt!.ts);
      fake.updated.length = 0;
      return { incidentId, channelId, promptTs: prompt!.ts };
    }
    const rewrites = (channel: string, ts: string) => fake.updated.filter((u) => u.channel === channel && u.ts === ts);
    const hasActions = (blocks: unknown[]) => JSON.stringify(blocks).includes('"actions"');

    it("a resolve (request, then confirm) rewrites the prompt without buttons", async () => {
      const { incidentId, channelId, promptTs } = await endedSoak("Soak settled by resolve");
      await requestResolve(env as any, incidentId, channelId, "U0ANN0001", "all quiet");
      const afterRequest = rewrites(channelId, promptTs);
      expect(afterRequest).toHaveLength(1);
      expect(afterRequest[0].text).toBe("Soak ended. Resolve requested by <@U0ANN0001>.");
      expect(hasActions(afterRequest[0].blocks)).toBe(false);

      expect(await confirmResolve(env as any, incidentId, "U0BEN0002")).toEqual({ ok: true });
      const all = rewrites(channelId, promptTs);
      expect(all).toHaveLength(2);
      expect(all[1].text).toContain("Soak ended. Resolved by <@U0ANN0001>, confirmed by <@U0BEN0002>.");
      expect(hasActions(all[1].blocks)).toBe(false);
      const row = await env.DB.prepare("SELECT soak_prompt_ts FROM incidents WHERE id = ?")
        .bind(incidentId)
        .first<{ soak_prompt_ts: string | null }>();
      expect(row?.soak_prompt_ts).toBeNull();

      // A stale Extend on the old prompt acts on nothing and says why, privately.
      await click(channelId, "U_CARA", SOAK_EXTEND_ACTION);
      expect(fake.ephemeral.some((e) => e.user === "U_CARA" && e.text.includes("no soak to extend"))).toBe(true);
      expect(rewrites(channelId, promptTs)).toHaveLength(2);
    });

    it("a status change off Monitoring rewrites the prompt", async () => {
      const { incidentId, channelId, promptTs } = await endedSoak("Soak settled by status");
      await postIncidentUpdate(env as any, incidentId, "error rate back up", "investigating", { by: "<@U_BOB>" });
      const r = rewrites(channelId, promptTs);
      expect(r).toHaveLength(1);
      expect(r[0].text).toBe("Soak ended. Status changed to Investigating.");
      expect(hasActions(r[0].blocks)).toBe(false);
    });

    it("a new soak rewrites the prompt, and the next check-back posts a new one", async () => {
      const { incidentId, channelId, promptTs } = await endedSoak("Soak settled by new soak");
      await postIncidentUpdate(env as any, incidentId, "watching again", "monitoring", { by: "<@U_BOB>", soakMs: 24 * H });
      const r = rewrites(channelId, promptTs);
      expect(r).toHaveLength(1);
      expect(r[0].text).toContain("Soak ended. Monitoring again until");
      expect(hasActions(r[0].blocks)).toBe(false);

      const until = Date.parse((await soakRow(incidentId))!.monitoring_until!);
      fake.postedBlocks.length = 0;
      expect((await sweepStakeholderReminders(env as any, new Date(until + 1000))).reminded).toBe(1);
      const next = fake.postedBlocks.find((b) => b.channel === channelId && b.text.includes("Soak ended"));
      expect(next?.ts).toBeTruthy();
      expect(next!.ts).not.toBe(promptTs);
    });

    it("a plain Monitoring update leaves the prompt and its buttons alone", async () => {
      const { incidentId, channelId, promptTs } = await endedSoak("Soak not settled");
      await postIncidentUpdate(env as any, incidentId, "still watching", "monitoring", { by: "<@U_BOB>" });
      expect(rewrites(channelId, promptTs)).toHaveLength(0);
    });
  });
});
