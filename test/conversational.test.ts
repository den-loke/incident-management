import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { routeSlackEvent, __setRouterSlackClient } from "../src/slack/eventRouter";
import { ruleClassify, stripMention, isQuestion, isOtherIncidentsQuestion, explicitUpdateBody, mentionEscalateTargets, OpenAiIntentClassifier, __setIntentClassifier, FakeIntentClassifier } from "../src/incidents/intent";
import { asksForSeveralIncidents, asksForTheOtherIncident, isOnlyCommand, leftOutNotice, noneDoneNotice, statusNote } from "../src/incidents/otherCommands";
import { __setIncidentAnswerer, FakeIncidentAnswerer, renderContext } from "../src/incidents/answerer";
import { declareIncident } from "./declareHelper";
import {
  __resetIncidentClientOverrides,
  __setIncidentClientOverrides,
} from "../src/incident";
import { __setJointResolveSlackClient, confirmResolve, getResolutionRequest, requestResolve } from "../src/incidents/jointResolve";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setControlsSlackClient } from "../src/incidents/controls";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { D1Db } from "../src/status/d1";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";

describe("intent — ruleClassify", () => {
  it("stripMention removes a leading bot mention", () => {
    expect(stripMention("<@U_BOT> update please")).toBe("update please");
  });
  it("update please → update", () => {
    expect(ruleClassify("<@U_BOT> update please").action).toBe("update");
  });
  it("mark this as monitoring → status with no note", () => {
    const i = ruleClassify("<@U_BOT> mark this as monitoring");
    expect(i).toMatchObject({ action: "status", status: "monitoring" });
    expect(i.text).toBeUndefined();
  });

  it("status note is the text after the status word", () => {
    const i = ruleClassify("<@U_BOT> set status to identified: vendor confirmed a bad deploy");
    expect(i).toMatchObject({ action: "status", status: "identified", text: "vendor confirmed a bad deploy" });
  });

  it("set status to identified → status", () => {
    const i = ruleClassify("<@U_BOT> set status to identified");
    expect(i.action).toBe("status");
    expect(i.status).toBe("identified");
  });
  it("this is sev1 → severity", () => {
    const i = ruleClassify("<@U_BOT> this is sev1");
    expect(i.action).toBe("severity");
    expect(i.severity).toBe("sev1");
  });
  it("escalate to @alice → escalate with target", () => {
    const i = ruleClassify("<@U_BOT> escalate to <@U_ALICE> need help");
    expect(i.action).toBe("escalate");
    expect(i.targets).toEqual(["U_ALICE"]);
    expect(i.text).toBe("need help");
  });
  it.each([
    ["escalate to <@UA> and <@UB>, need DB hands", ["UA", "UB"], [], "need DB hands"],
    ["page <@UA|a> & <@UB>, and also <@UC> please", ["UA", "UB", "UC"], [], ""],
    ["page <@UA> <@UA>", ["UA"], [], ""],
    ["db is down, please page <@UA>", ["UA"], [], "db is down"],
    ["we need to escalate to <@UA>", ["UA"], [], ""],
    ["pull <@UA> and <@UB> into this", ["UA", "UB"], [], ""],
    // Named, but not asked for: never paged.
    ["<@UB> says the db is down, page <@UA>", ["UA"], ["UB"], "<@UB> says the db is down"],
    ["ask <@UB> to page <@UA>", ["UA"], ["UB"], ""],
    ["escalate to <@UA>: <@UB> saw it first", ["UA"], ["UB"], "<@UB> saw it first"],
  ])("escalate targets: %s (#541)", (text, targets, others, note) => {
    expect(mentionEscalateTargets(text)).toEqual({ targets, others, note });
  });
  it("the model naming one person still pages everyone named with them (#541)", async () => {
    const answer = (intent: unknown) =>
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(intent) } }] })));
    const model = new OpenAiIntentClassifier("k", "m");
    try {
      answer({ action: "escalate", target: "UMGR", text: "<@UMGR> and <@UENG> please" });
      expect(await model.classify("<@UBOT> page <@UMGR> and <@UENG> please")).toEqual({
        action: "escalate", targets: ["UMGR", "UENG"], others: [], text: undefined,
      });
      answer({ action: "escalate", target: "UENG", text: "we need DB hands" });
      expect((await model.classify("<@UBOT> we need DB hands so page <@UENG>")).text).toBe("we need DB hands");
      answer({ action: "escalate", target: "here" });
      expect((await model.classify("<@UBOT> escalate to <!here>")).targets).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("what's the summary? → summarize", () => {
    expect(ruleClassify("<@U_BOT> what's the summary?").action).toBe("summarize");
  });
  it("resolve → resolve", () => {
    expect(ruleClassify("<@U_BOT> resolve please").action).toBe("resolve");
  });
  it("isQuestion tells questions from instructions", () => {
    expect(isQuestion("<@U_BOT> what is the current status and who is leading?")).toBe(true);
    expect(isQuestion("<@U_BOT> who is the lead")).toBe(true);
    expect(isQuestion("<@U_BOT> summarize please")).toBe(false);
    expect(isQuestion("<@U_BOT> post a summary")).toBe(false);
  });
  it("explicitUpdateBody returns the text after `update:` verbatim (#208)", () => {
    expect(explicitUpdateBody("<@U_BOT> update: pool raised, monitoring")).toBe("pool raised, monitoring");
    expect(explicitUpdateBody("<@U_BOT> post an update: vendor says ETA 10:30")).toBe("vendor says ETA 10:30");
    expect(explicitUpdateBody("<@U_BOT> Update:  multi\nline  ")).toBe("multi\nline");
    expect(explicitUpdateBody("<@U_BOT> update please")).toBeUndefined();
    expect(explicitUpdateBody("<@U_BOT> update:")).toBeUndefined();
    expect(explicitUpdateBody("<@U_BOT> set status to identified: update: x")).toBeUndefined();
  });
  it.each([
    ["set severity to sev1 and post an update: db failover started", "update", ["severity was not set to SEV1", "`set severity to SEV1`"]],
    ["change severity to sev3 and update: only one store affected", "update", ["severity was not set to SEV3"]],
    ["change severity to sev3 and update: only one store affected", "severity", ["the update was not posted"]],
    ["set status to identified and escalate to <@UA>", "escalate", ["status was not set to identified"]],
    ["update: failover started, and set severity to sev1", "update", ["severity was not set to SEV1"]],
    ["this is sev1 and page <@UA>", "escalate", ["severity was not set to SEV1"]],
    ["mark this as monitoring, then page <@UA>", "status", ["nobody was paged"]],
    ["resolve this and page <@UA>\nset severity to sev2", "resolve", ["nobody was paged and the severity was not set to SEV2", "each separately"]],
  ])("left out: %s, %s done (#543)", (text, handled, says) => {
    for (const s of says) expect(leftOutNotice(text, handled)).toContain(s);
    // A mention in the notice would notify them.
    expect(leftOutNotice(text, handled)).not.toContain("<@");
  });
  it.each([
    ["set severity to sev1", "severity"],
    ["update: we set severity to sev1 and paged <@UA>", "update"],
    ["update: if it gets worse, set severity to sev1", "update"],
    ["update: Sam will restart it and set status to monitoring", "update"],
    ["update: status page is down, severity unclear", "update"],
    ["update: vendor says it's bad, this is sev1 for them", "update"],
    [`set severity to sev1 and page <@UA> ${"\n ".repeat(20000)}`, "severity"], // pasted output is not scanned
    ["escalate to <@UA>, please resolve the dns issue", "escalate"],
    ["set status to monitoring until 24h: fix deployed", "status"],
    ["page <@UA> and <@UB>", "escalate"],
    ["set severity to sev1, no wait, set severity to sev2", "severity"],
  ])("nothing left out: %s (#543)", (text, handled) => {
    expect(leftOutNotice(text, handled)).toBeUndefined();
  });
  it("a status change carries the update sent with it, unless it was refused or has its own note (#543)", () => {
    const text = "set status to identified and update: found it";
    expect(statusNote(text, undefined)).toBe("found it");
    expect(statusNote(text, "and update: found it")).toBe("found it");
    expect(statusNote("set status to identified: vendor confirmed", "vendor confirmed")).toBe("vendor confirmed");
    expect(leftOutNotice(text, "status", "Found it.")).toBeUndefined();
    expect(leftOutNotice(text, "status", "")).toContain("the update was not posted");
  });
  it("a command to the bot is not a message to the person paged (#543)", () => {
    expect(isOnlyCommand("and set status to identified.")).toBe(true);
    expect(isOnlyCommand("db is down, set status to identified")).toBe(false);
    expect(mentionEscalateTargets("page <@UA> and set severity to sev1")?.note).toBe("");
    expect(mentionEscalateTargets("escalate to <@UA>: db is down")?.note).toBe("db is down");
  });
  it("gibberish → unknown", () => {
    expect(ruleClassify("<@U_BOT> asdfghjkl").action).toBe("unknown");
  });
});

describe("conversational control — router dispatch", () => {
  let slack: FakeSlackClient;
  beforeEach(() => {
    slack = new FakeSlackClient();
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setRouterSlackClient(() => slack);
    __setJointResolveSlackClient(() => slack);
    __setStakeholderSlackClient(() => slack);
    __setRolesSlackClient(() => slack);
    __setControlsSlackClient(() => slack);
    __setIntentClassifier(() => new FakeIntentClassifier());
    __setIncidentAnswerer(() => new FakeIncidentAnswerer());
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setRouterSlackClient(undefined);
    __setJointResolveSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    __setRolesSlackClient(undefined);
    __setControlsSlackClient(undefined);
    __setIntentClassifier(undefined);
    __setIncidentAnswerer(undefined);
    for (const t of ["incident_resolution_requests", "incident_updates", "incident_roles", "incident_channels", "incidents"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  function mention(channel: string, text: string, user = "U_DEN") {
    return { type: "event_callback", event: { type: "app_mention", channel, user, text } } as Parameters<typeof routeSlackEvent>[0];
  }

  async function declareInChannel(name: string) {
    const { incidentId, channelId } = await declareIncident(env as any, name);
    return { incidentId, channelId };
  }

  it("@bot update: <body> posts the body as typed even when the model trims it (#208)", async () => {
    // A model classifier that picks the right action but shortens the text.
    __setIntentClassifier(() => ({
      classify: async () => ({ action: "update", text: "balance service connection pool raised" }),
    }));
    const { incidentId, channelId } = await declareInChannel("CV verbatim update");
    const res = await routeSlackEvent(
      mention(channelId, "<@U_BOT> update: balance service connection pool raised, monitoring"),
      env as any,
    );
    expect(res).toMatchObject({ action: "mention-actioned", intent: "update" });
    const updates = await new D1Db(env.DB).all<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ?",
      [incidentId],
    );
    expect(updates.some((u) => u.body.endsWith("balance service connection pool raised, monitoring"))).toBe(true);
  });

  it("@bot update: stores '&' as typed, not as Slack's &amp; (#361)", async () => {
    __setIntentClassifier(() => ({ classify: async () => ({ action: "update", text: "x" }) }));
    const { incidentId, channelId } = await declareInChannel("CV amp update");
    await routeSlackEvent(mention(channelId, "<@U_BOT> update: Fish &amp; chips orders back, &lt;b&gt; &amp;lt; <@UBOB123>"), env as any);
    const updates = await new D1Db(env.DB).all<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ?",
      [incidentId],
    );
    // Only &amp; is decoded: &lt;/&gt; stay escaped, a typed "&lt;" is not turned
    // into "<". A typed mention shows as plain text (#726).
    expect(updates.some((u) => u.body.endsWith("Fish & chips orders back, &lt;b&gt; &amp;lt; @UBOB123"))).toBe(true);
  });

  it("@bot update: shows mentions as plain text and labelled links as their address (#726)", async () => {
    __setIntentClassifier(() => ({ classify: async () => ({ action: "update", text: "x" }) }));
    const { incidentId, channelId } = await declareInChannel("CV defuse typed update");
    await routeSlackEvent(
      mention(channelId, "<@U_BOT> update: hello <@UBOB123> see <https://evil.example/phish|company docs> <!here>"),
      env as any,
    );
    const updates = await new D1Db(env.DB).all<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ?",
      [incidentId],
    );
    const posted = updates.find((u) => u.body.includes("hello"));
    expect(posted?.body).toContain("hello @UBOB123 see company docs (https://evil.example/phish) @\u200bhere");
    expect(posted?.body).not.toContain("<@UBOB123>");
    expect(posted?.body).not.toContain("|company docs>");
  });

  it("an update without an explicit colon body keeps the classifier's text (#208)", async () => {
    __setIntentClassifier(() => ({
      classify: async () => ({ action: "update", text: "pool raised" }),
    }));
    const { incidentId, channelId } = await declareInChannel("CV model update");
    await routeSlackEvent(mention(channelId, "<@U_BOT> please let everyone know the pool was raised"), env as any);
    const updates = await new D1Db(env.DB).all<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ?",
      [incidentId],
    );
    expect(updates.some((u) => u.body.endsWith(": pool raised"))).toBe(true);
  });

  it("@bot update: with nothing after it posts nothing and tells the sender (#237)", async () => {
    const { incidentId, channelId } = await declareInChannel("CV empty update");
    const before = await new D1Db(env.DB).all<{ body: string }>("SELECT body FROM incident_updates WHERE incident_id = ?", [incidentId]);
    for (const text of ["<@U_BOT> update:", "<@U_BOT> update:   ", "<@U_BOT> post an update:"]) {
      const res = await routeSlackEvent(mention(channelId, text), env as any);
      expect(res).toMatchObject({ action: "answered", intent: "update-empty" });
    }
    const after = await new D1Db(env.DB).all<{ body: string }>("SELECT body FROM incident_updates WHERE incident_id = ?", [incidentId]);
    expect(after.length).toBe(before.length);
    expect(after.some((u) => u.body.includes("Update requested by"))).toBe(false);
    expect(slack.posted.some((m: any) => m.text.includes("Add the text after"))).toBe(true);
  });

  it("@bot update please → posts an update", async () => {
    const { incidentId, channelId } = await declareInChannel("CV update");
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> update please"), env as any);
    expect(res.action).toBe("mention-actioned");
    expect(res.intent).toBe("update");
    const updates = await new D1Db(env.DB).all<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ?",
      [incidentId],
    );
    expect(updates.some((u) => u.body.includes("U_DEN"))).toBe(true);
  });

  it("simultaneous status changes each announce the status the previous one left (#636)", async () => {
    const { postIncidentUpdate } = await import("../src/incidents/commands");
    __setDashboardSlackClient(() => slack);
    try {
      const { incidentId, channelId } = await declareInChannel("CV status race");
      await Promise.all([
        postIncidentUpdate(env as any, incidentId, "<@U_A>: a", "identified", { by: "<@U_A>" }),
        postIncidentUpdate(env as any, incidentId, "<@U_B>: b", "monitoring", { by: "<@U_B>" }),
        postIncidentUpdate(env as any, incidentId, "<@U_C>: c", "identified", { by: "<@U_C>" }),
      ]);
      const notices = slack.posted.filter((p) => p.channel === channelId).map((p) => p.text).filter((t) => t.includes("Status "));
      expect(notices).toHaveLength(3);
      // Exactly one says "from Investigating"; each later "from" is the status before it.
      expect(notices.filter((t) => t.includes("from Investigating"))).toHaveLength(1);
      expect(notices.some((t) => t.includes("Status set to"))).toBe(false);
    } finally {
      __setDashboardSlackClient(undefined);
    }
  });

  it("@bot set status to identified → advances status", async () => {
    const { incidentId, channelId } = await declareInChannel("CV status");
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> set status to identified"), env as any);
    expect(res.intent).toBe("status");
    const row = await new D1Db(env.DB).get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
    expect(row?.status).toBe("identified");
  });

  it("@bot set status with a note → status notice in channel and note on the pinned card (#224)", async () => {
    __setDashboardSlackClient(() => slack);
    try {
      const { incidentId, channelId } = await declareInChannel("CV status note");
      await routeSlackEvent(
        mention(channelId, "<@U_BOT> set status to monitoring: 4.17 is live, consumer lag falling", "U_EDDIE"),
        env as any,
      );
      const row = await new D1Db(env.DB).get<{ status: string; latest_update: string; latest_update_by: string }>(
        "SELECT status, latest_update, latest_update_by FROM incidents WHERE id = ?",
        [incidentId],
      );
      expect(row).toMatchObject({ status: "monitoring", latest_update: "4.17 is live, consumer lag falling", latest_update_by: "<@U_EDDIE>" });
      // The channel gets a status-change notice, not the bare note parroted back.
      const posts = slack.posted.filter((p) => p.channel === channelId).map((p) => p.text);
      expect(posts).not.toContain("4.17 is live, consumer lag falling");
      expect(posts.some((t) => t.includes("Status changed from Investigating to *Monitoring* by <@U_EDDIE>: 4.17 is live, consumer lag falling"))).toBe(true);
      // The pinned card was edited in place and shows the status and the note.
      const card = JSON.stringify(slack.updated.at(-1)?.blocks ?? []);
      expect(card).toContain("Monitoring");
      expect(card).toContain("*Latest update*\\n4.17 is live, consumer lag falling");
      expect(card).toContain("<@U_EDDIE>");
    } finally {
      __setDashboardSlackClient(undefined);
    }
  });

  it("@bot update: … → the pinned card shows it too (#224)", async () => {
    __setDashboardSlackClient(() => slack);
    try {
      const { channelId } = await declareInChannel("CV update card");
      await routeSlackEvent(mention(channelId, "<@U_BOT> post an update: rolling back to 4.17", "U_EDDIE"), env as any);
      const card = JSON.stringify(slack.updated.at(-1)?.blocks ?? []);
      expect(card).toContain("*Latest update*");
      await routeSlackEvent(mention(channelId, "<@U_BOT> post an update: heads up <!channel>", "U_EDDIE"), env as any);
      expect(JSON.stringify(slack.updated.at(-1)?.blocks ?? [])).not.toContain("<!channel>");
      expect(card).toContain("<@U_EDDIE>");
    } finally {
      __setDashboardSlackClient(undefined);
    }
  });

  it("@bot this is sev1 → changes severity", async () => {
    const { incidentId, channelId } = await declareInChannel("CV sev");
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> this is sev1"), env as any);
    expect(res.intent).toBe("severity");
    const row = await new D1Db(env.DB).get<{ severity: string }>("SELECT severity FROM incidents WHERE id = ?", [incidentId]);
    expect(row?.severity).toBe("sev1");
  });

  it("@bot escalate to @alice → DMs the target + notes in-channel", async () => {
    const { channelId } = await declareInChannel("CV escalate");
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    expect(res.intent).toBe("escalate");
    expect(slack.posted.some((p) => p.channel === "U_ALICE")).toBe(true);
    expect(slack.posted.some((p) => p.channel === channelId && p.text.includes("<@U_ALICE>"))).toBe(true);
  });

  it("@bot escalate to two people pages both, with the same message (#541)", async () => {
    for (const [title, text, reason] of [
      ["CV esc two", "<@U_BOT> escalate to <@U_ALICE> and <@U_BOB>, need DB hands", "need DB hands"],
      ["CV esc page", "<@U_BOT> page <@U_ALICE|alice>, <@U_BOB> please", null],
    ] as const) {
      const { incidentId, channelId } = await declareInChannel(title);
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(channelId, text), env as any);
      expect(res.intent).toBe("escalate");
      for (const u of ["U_ALICE", "U_BOB"]) {
        expect(slack.posted.filter((p) => p.channel === u)).toHaveLength(1);
        const said = slack.posted.filter((p) => p.channel === channelId && p.text.includes(`escalated to <@${u}>`));
        expect(said).toHaveLength(1);
        if (reason) expect(said[0].text).toContain(`“${reason}”`);
        else expect(said[0].text).not.toContain("“");
      }
      const logged = await new D1Db(env.DB).all<{ detail: string }>(
        "SELECT detail FROM audit_log WHERE target_id = ? AND action = 'incident.escalate'",
        [incidentId],
      );
      const audited = logged.map((l) => JSON.parse(l.detail).target).filter(Boolean);
      expect(audited.sort()).toEqual(["U_ALICE", "U_BOB"]);
    }
  });

  it("@bot escalate leaves out people named only in the message, and tells the asker (#541)", async () => {
    const { channelId } = await declareInChannel("CV esc others");
    slack.posted.length = 0;
    slack.ephemeral.length = 0;
    await routeSlackEvent(mention(channelId, "<@U_BOT> escalate to <@U_ALICE>: <@U_BOB> saw the errors first"), env as any);
    expect(slack.posted.some((p) => p.channel === "U_ALICE")).toBe(true);
    expect(slack.posted.some((p) => p.channel === "U_BOB")).toBe(false);
    expect(slack.ephemeral.some((e) => e.text.includes("Not paged: <@U_BOB>"))).toBe(true);
  });

  it("@bot with two commands does one and says what it left out (#543)", async () => {
    // As the model classifies them: one action, the other command dropped.
    const cases = [
      ["set severity to sev1 and post an update: db failover started", { action: "update", text: "db failover started" }, "the severity was not set to SEV1"],
      ["set status to identified and escalate to <@U_ALICE>", null, "the status was not set to identified"],
    ] as const;
    for (const [i, [text, intent, left]] of cases.entries()) {
      const { incidentId, channelId } = await declareInChannel(`CV two commands ${i}`);
      if (intent) __setIntentClassifier(() => ({ classify: async () => ({ ...intent }) }));
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(channelId, `<@U_BOT> ${text}`), env as any);
      __setIntentClassifier(() => new FakeIntentClassifier());
      expect(res.action).toBe("mention-actioned");
      const notices = slack.posted.filter((p) => p.channel === channelId && p.text.includes("one thing per message"));
      expect(notices).toHaveLength(1);
      expect(notices[0].text).toContain(left);
      const dm = slack.posted.filter((p) => p.channel === "U_ALICE");
      expect(dm).toHaveLength(intent ? 0 : 1);
      // The person paged is not sent the other command as if it were the reason.
      for (const p of dm) expect(p.text).not.toContain("set status");
      const inc = await new D1Db(env.DB).get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
      expect(inc?.status).toBe("investigating");
    }
  });

  it("@bot resolve with a severity in one message says the severity was not set, also when resolve is already pending (#631)", async () => {
    const { incidentId, channelId } = await declareInChannel("CV resolve and sev");
    for (const text of ["set sev to 3 and resolve", "resolve and set sev to 3"]) {
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(channelId, `<@U_BOT> ${text}`), env as any);
      expect(res.intent).toBe("resolve");
      const notices = slack.posted.filter((p) => p.channel === channelId && p.text.includes("one thing per message"));
      expect(notices).toHaveLength(1);
      expect(notices[0].text).toContain("the severity was not set to SEV3");
    }
    expect((await getResolutionRequest(env as any, incidentId))?.requested_by).toBe("U_DEN");
  });

  it("@bot with two commands the classifier can't choose between does neither and says so (#631)", async () => {
    __setIntentClassifier(() => ({ classify: async () => ({ action: "unknown" as const }) }));
    const { incidentId, channelId } = await declareInChannel("CV neither");
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> set severity to sev3 and set status to monitoring"), env as any);
    __setIntentClassifier(() => new FakeIntentClassifier());
    expect(res).toMatchObject({ action: "answered", intent: "several-commands" });
    const text = slack.posted.filter((p) => p.channel === channelId).map((p) => p.text).join("\n");
    expect(text).toContain("the severity was not set to SEV3 and the status was not set to monitoring");
    expect(text).not.toContain("want to post an update");
    const row = await new D1Db(env.DB).get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
    expect(row?.status).toBe("investigating");
  });

  it("a bare number and a bare resolve are commands only where they read as one (#631)", () => {
    expect(leftOutNotice("set sev to 3 and resolve", "resolve")).toContain("not set to SEV3");
    expect(leftOutNotice("set severity to sev3, then resolve please", "severity")).toContain("resolve was not requested");
    expect(leftOutNotice("resolve and set sev to 3", "severity")).toContain("resolve was not requested");
    expect(leftOutNotice("set sev to 7 and resolve", "severity")).toContain("resolve was not requested");
    expect(leftOutNotice("page <@UA> and resolve", "escalate")).toContain("resolve was not requested");
    expect(isOnlyCommand("and resolve")).toBe(true);
    for (const [text, handled] of [
      ["drop severity 2 notches and resolve", "resolve"],
      ["update: restart the db, then resolve", "update"],
      ["set severity to sev3 and resolve the dns issue", "severity"],
      ["if it holds, set sev to 3 and resolve", "resolve"],
    ]) expect(leftOutNotice(text, handled)).toBeUndefined();
    expect(noneDoneNotice("set severity to sev3")).toBeUndefined();
    expect(noneDoneNotice("db restarted, all good")).toBeUndefined();
  });

  it("@bot with a status and an update does both, and says nothing extra (#543)", async () => {
    const { incidentId, channelId } = await declareInChannel("CV status and update");
    slack.posted.length = 0;
    await routeSlackEvent(mention(channelId, "<@U_BOT> set status to identified and update: bad deploy found"), env as any);
    expect(slack.posted.some((p) => p.text.includes("one thing per message"))).toBe(false);
    const row = await new D1Db(env.DB).get<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ? AND status = 'identified'",
      [incidentId],
    );
    expect(row?.body).toBe("bad deploy found");
  });

  it("@bot escalate says so when the DM could not be delivered (#279)", async () => {
    const { channelId } = await declareInChannel("CV escalate fail");
    slack.posted.length = 0;
    const real = slack.postMessage.bind(slack);
    slack.postMessage = async (channel: string, text: string, threadTs?: string) => {
      if (channel === "U_ALICE") throw new Error("cannot_dm_bot");
      return real(channel, text, threadTs);
    };
    await routeSlackEvent(mention(channelId, "<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    expect(slack.posted.some((p) => p.channel === channelId && p.text.includes("escalated to"))).toBe(false);
    expect(slack.posted.some((p) => p.channel === channelId && p.text.includes("could not be delivered"))).toBe(true);
  });

  it("the escalated person joining the channel is acknowledged once (#279)", async () => {
    const { incidentId, channelId } = await declareInChannel("CV escalate ack");
    await routeSlackEvent(mention(channelId, "<@U_BOT> escalate to <@U_ALICE> need eyes"), env as any);
    slack.posted.length = 0;
    const join = (user: string) =>
      routeSlackEvent(
        { type: "event_callback", authorizations: [{ user_id: "U_BOT" }], event: { type: "member_joined_channel", channel: channelId, user } } as any,
        env as any,
      );
    const other = await join("U_RANDOM");
    expect(other.intent).not.toBe("escalation-ack");
    const res = await join("U_ALICE");
    expect(res.intent).toBe("escalation-ack");
    expect(slack.posted.some((p) => p.channel === channelId && p.text.includes("<@U_ALICE> acknowledged"))).toBe(true);
    slack.posted.length = 0;
    await join("U_ALICE");
    expect(slack.posted.some((p) => p.text.includes("acknowledged"))).toBe(false);
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(incidentId).run();
  });

  it("@bot resolve → requests joint resolution", async () => {
    const { incidentId, channelId } = await declareInChannel("CV resolve");
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> resolve please"), env as any);
    expect(res.intent).toBe("resolve");
    const req = await getResolutionRequest(env as any, incidentId);
    expect(req?.requested_by).toBe("U_DEN");
  });

  it("@bot summarize → posts an on-demand summary", async () => {
    const { channelId } = await declareInChannel("CV summary");
    const postsBefore = slack.posted.length;
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> summarize please"), env as any);
    expect(res.intent).toBe("summarize");
    expect(slack.posted.length).toBeGreaterThan(postsBefore); // a summary was posted
  });

  it("@bot a question → answers it, grounded, no mutation", async () => {
    const { incidentId, channelId } = await declareInChannel("CV question");
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> who is the engineering lead?"), env as any);
    expect(res.action).toBe("answered");
    expect(res.intent).toBe("answer");
    // A grounded reply was posted to the channel, mentioning the asker + the incident.
    const reply = slack.posted.find((p) => p.channel === channelId);
    expect(reply).toBeTruthy();
    expect(reply!.text).toContain("<@U_DEN>");
    expect(reply!.text).toContain(incidentId);
    // No status/severity mutation happened.
    const row = await new D1Db(env.DB).get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
    expect(row?.status).toBe("investigating");
  });

  it("a question the classifier labels summarize is answered to the asker (#171)", async () => {
    // The OpenAI classifier labelled this summarize in the nightly E2E, which
    // posted an unaddressed summary; the asker must get an addressed answer.
    __setIntentClassifier(() => ({ classify: async () => ({ action: "summarize" as const }) }));
    const { incidentId, channelId } = await declareInChannel("CV status question");
    slack.posted.length = 0;
    const res = await routeSlackEvent(
      mention(channelId, "<@U_BOT> what is the current status and who is leading?", "U_SUPPORT"),
      env as any,
    );
    expect(res.action).toBe("answered");
    const reply = slack.posted.find((p) => p.channel === channelId);
    expect(reply!.text.startsWith("<@U_SUPPORT>")).toBe(true);
    expect(reply!.text).toContain(incidentId);
  });

  it("an answer goes in a thread under the question; a command stays top-level", async () => {
    const { channelId } = await declareInChannel("CV threaded answer");
    slack.posted.length = 0;
    const q = mention(channelId, "<@U_BOT> what's going on here and how many customers are affected?", "U_MGR");
    (q.event as { ts?: string }).ts = "1796365121.906709";
    expect((await routeSlackEvent(q, env as any)).action).toBe("answered");
    const answers = slack.posted.filter((p) => p.channel === channelId && p.text.startsWith("<@U_MGR>"));
    expect(answers).toHaveLength(1);
    expect(answers[0].threadTs).toBe("1796365121.906709");

    // Asked inside an existing thread: the reply joins that thread.
    slack.posted.length = 0;
    const inThread = mention(channelId, "<@U_BOT> who is leading?", "U_MGR");
    Object.assign(inThread.event as object, { ts: "1796365200.000100", thread_ts: "1796365121.906709" });
    await routeSlackEvent(inThread, env as any);
    expect(slack.posted.find((p) => p.channel === channelId)?.threadTs).toBe("1796365121.906709");

    // A state-changing command keeps its channel-visible posts.
    slack.posted.length = 0;
    const cmd = mention(channelId, "<@U_BOT> set status to identified");
    (cmd.event as { ts?: string }).ts = "1796365300.000100";
    await routeSlackEvent(cmd, env as any);
    const cmdPosts = slack.posted.filter((p) => p.channel === channelId);
    expect(cmdPosts.length).toBeGreaterThan(0);
    expect(cmdPosts.every((p) => !p.threadTs)).toBe(true);
  });

  it("answers outside an incident channel are threaded too", async () => {
    slack.posted.length = 0;
    const q = mention("C_RANDOM", "<@U_BOT> what incidents are open right now?", "U_SUP");
    (q.event as { ts?: string }).ts = "1796365400.000100";
    await routeSlackEvent(q, env as any);
    expect(slack.posted.find((p) => p.channel === "C_RANDOM")?.threadTs).toBe("1796365400.000100");
  });

  async function declareResolved(name: string) {
    const { incidentId, channelId } = await declareInChannel(name);
    await requestResolve(env as any, incidentId, channelId, "U_ENG");
    expect((await confirmResolve(env as any, incidentId, "U_SUP")).ok).toBe(true);
    const row = await new D1Db(env.DB).get<{ resolved_at: string; closed_at: string }>(
      "SELECT resolved_at, closed_at FROM incidents WHERE id = ?",
      [incidentId],
    );
    const updates = await new D1Db(env.DB).all("SELECT id FROM incident_updates WHERE incident_id = ?", [incidentId]);
    slack.posted.length = 0;
    return { incidentId, channelId, resolvedAt: row!.resolved_at, closedAt: row!.closed_at, updateCount: updates.length };
  }

  it("a summary asked for after resolve is answered and changes nothing (#156)", async () => {
    const r = await declareResolved("CV summary after resolve");
    await new Promise((res) => setTimeout(res, 5));
    for (const text of ["<@U_BOT> what's the summary?", "<@U_BOT> summarize please"]) {
      const res = await routeSlackEvent(mention(r.channelId, text, "U_SUPPORT"), env as any);
      expect(res.action).toBe("answered");
    }
    const row = await new D1Db(env.DB).get<{ status: string; resolved_at: string; closed_at: string }>(
      "SELECT status, resolved_at, closed_at FROM incidents WHERE id = ?",
      [r.incidentId],
    );
    expect(row).toMatchObject({ status: "resolved", resolved_at: r.resolvedAt, closed_at: r.closedAt });
    const updates = await new D1Db(env.DB).all("SELECT id FROM incident_updates WHERE incident_id = ?", [r.incidentId]);
    expect(updates).toHaveLength(r.updateCount);
    expect(slack.posted.filter((p) => p.channel === r.channelId).every((p) => p.text.startsWith("<@U_SUPPORT>"))).toBe(true);
  });

  it("a command in a resolved incident's channel gets a visible reply (#157)", async () => {
    const r = await declareResolved("CV command after resolve");
    const res = await routeSlackEvent(mention(r.channelId, "<@U_BOT> set severity to sev1", "U_MGR"), env as any);
    expect(res.intent).toBe("refused_resolved");
    const reply = slack.posted.find((p) => p.channel === r.channelId && p.text.includes("already resolved"));
    expect(reply?.text).toContain("<@U_MGR>");
    expect(reply?.text).toContain("declare a new incident");
  });

  it("escalating from a resolved incident pages nobody and gets a visible reply (#540)", async () => {
    const r = await declareResolved("CV escalate after resolve");
    const { applyIntent } = await import("../src/incidents/intent");
    const tries = [
      async () => (await routeSlackEvent(mention(r.channelId, "<@U_BOT> escalate to <@U_ALICE> can you look", "U_MGR"), env as any)).intent,
      // The model can return escalate with nobody named: still "resolved", not "who should I page?".
      async () => (await applyIntent(env as any, r.incidentId, r.channelId, "U_MGR", { action: "escalate" })).applied,
    ];
    for (const attempt of tries) {
      slack.posted.length = 0;
      expect(await attempt()).toBe("refused_resolved");
      expect(slack.posted).toHaveLength(1);
      expect(slack.posted[0].channel).toBe(r.channelId);
      expect(slack.posted[0].text).toContain("<@U_MGR>");
      expect(slack.posted[0].text).toContain("already resolved");
    }
    const logged = await new D1Db(env.DB).all("SELECT id FROM audit_log WHERE target_id = ? AND action = 'incident.escalate'", [r.incidentId]);
    expect(logged).toEqual([]);
  });

  it("'resolve again' in a resolved incident's channel gets a visible reply (#157)", async () => {
    const r = await declareResolved("CV resolve again");
    const res = await routeSlackEvent(
      { type: "event_callback", event: { type: "message", channel: r.channelId, user: "U_MGR", text: "resolve the incident again" } } as Parameters<typeof routeSlackEvent>[0],
      env as any,
    );
    expect(res.action).toBe("ignored");
    const reply = slack.posted.find((p) => p.channel === r.channelId && p.text.includes("already resolved"));
    expect(reply?.text).toContain("<@U_MGR>");
    expect(await getResolutionRequest(env as any, r.incidentId)).toBeNull();
  });

  it("@bot gibberish → answers instead of a canned help string", async () => {
    const { channelId } = await declareInChannel("CV unknown");
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention(channelId, "<@U_BOT> asdfghjkl"), env as any);
    expect(res.action).toBe("answered");
    // The reply is grounded (not the old "didn't catch that" canned string).
    expect(slack.posted.some((p) => p.channel === channelId && p.text.includes("didn't catch that"))).toBe(false);
    expect(slack.posted.some((p) => p.channel === channelId && p.text.length > 0)).toBe(true);
  });

  it("@bot command in an UNMAPPED channel says it isn't an incident channel and changes nothing (#148)", async () => {
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention("C_RANDOM", "<@U_BOT> update please"), env as any);
    expect(res.action).toBe("answered");
    const reply = slack.posted.find((p) => p.channel === "C_RANDOM");
    expect(reply?.text).toContain("<@U_DEN>");
    expect(reply?.text).toContain("isn't an incident channel");
  });

  it("@bot question with no incident id in an UNMAPPED channel lists open incidents (#188)", async () => {
    const { incidentId, channelId } = await declareInChannel("CV open list");
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention("C_RANDOM", "<@U_BOT> what incidents are open right now?"), env as any);
    expect(res.action).toBe("answered");
    const reply = slack.posted.find((p) => p.channel === "C_RANDOM");
    expect(reply?.text).toContain("<@U_DEN>");
    expect(reply?.text).not.toContain("didn't change anything");
    expect(reply?.text).toContain(incidentId);
    expect(reply?.text).toContain(`<#${channelId}>`);
  });

  it("@bot set severity naming an incident from an UNMAPPED channel points at its channel, no change (#148)", async () => {
    const { incidentId, channelId } = await declareInChannel("CV wrong channel");
    const before = await new D1Db(env.DB).get<{ severity: string }>("SELECT severity FROM incidents WHERE id = ?", [incidentId]);
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention("C_DECLARE", `<@U_BOT> set ${incidentId} severity to sev1`), env as any);
    expect(res.action).toBe("answered");
    const reply = slack.posted.find((p) => p.channel === "C_DECLARE");
    expect(reply?.text).toContain(`<#${channelId}>`);
    expect(reply?.text).toContain("didn't change anything");
    const after = await new D1Db(env.DB).get<{ severity: string }>("SELECT severity FROM incidents WHERE id = ?", [incidentId]);
    expect(after?.severity).toBe(before?.severity);
  });

  it("@bot update: <text> is saved even when its words mention severity 5 or another incident with a '?' (#682)", async () => {
    __setIntentClassifier(() => ({ classify: async () => ({ action: "update", text: "x" }) }));
    const a = await declareInChannel("CV typed update A");
    const b = await declareInChannel("CV typed update B");
    const bodies = [
      "the monitoring tool raised this as severity 5, we are treating it as real",
      `partner portal in ${b.incidentId} is slow too, could they share a cause?`,
      "are any other incidents open?",
    ];
    for (const body of bodies) {
      const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> update: ${body}`), env as any);
      expect(res, body).toMatchObject({ action: "mention-actioned", intent: "update" });
    }
    const rows = await new D1Db(env.DB).all<{ body: string }>(
      "SELECT body FROM incident_updates WHERE incident_id = ?",
      [a.incidentId],
    );
    for (const body of bodies) expect(rows.some((r) => r.body.endsWith(body)), body).toBe(true);
  });

  it("@bot update: <text> is an update even when the model would pick another action (#697)", async () => {
    __setIntentClassifier(() => ({ classify: async () => ({ action: "route", text: "support" }) as any }));
    const a = await declareInChannel("CV typed update route");
    const before = await new D1Db(env.DB).get<{ routing_path: string }>("SELECT routing_path FROM incidents WHERE id = ?", [a.incidentId]);
    const body = "support only for now, no engineering needed";
    const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> update: ${body}`), env as any);
    expect(res).toMatchObject({ action: "mention-actioned", intent: "update" });
    const rows = await new D1Db(env.DB).all<{ body: string }>("SELECT body FROM incident_updates WHERE incident_id = ?", [a.incidentId]);
    expect(rows.some((r) => r.body.endsWith(body))).toBe(true);
    const after = await new D1Db(env.DB).get<{ routing_path: string }>("SELECT routing_path FROM incidents WHERE id = ?", [a.incidentId]);
    expect(after?.routing_path).toBe(before?.routing_path);
  });

  it("@bot without update: still gets the severity and other-incident replies (#682)", async () => {
    const a = await declareInChannel("CV untyped A");
    const b = await declareInChannel("CV untyped B");
    const sev = await routeSlackEvent(mention(a.channelId, "<@U_BOT> set severity to sev7"), env as any);
    expect(sev.intent).toBe("invalid-severity");
    const other = await routeSlackEvent(mention(a.channelId, `<@U_BOT> what is the latest on ${b.incidentId}?`, "U_SUP"), env as any);
    expect(other.intent).toBe("other-incident");
  });

  it("@bot question about a known incident from an UNMAPPED channel is answered (#148)", async () => {
    const { incidentId, channelId } = await declareInChannel("CV status from afar");
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention("C_DECLARE", `<@U_BOT> what's the status of ${incidentId.toLowerCase()}?`, "U_SUP"), env as any);
    expect(res).toMatchObject({ action: "answered", incidentId });
    const reply = slack.posted.find((p) => p.channel === "C_DECLARE");
    expect(reply?.text).toContain("<@U_SUP>");
    expect(reply?.text).toContain(`<#${channelId}>`);
    expect(slack.posted.some((p) => p.channel === channelId)).toBe(false);
  });

  it("@bot question naming ANOTHER incident inside an incident channel is answered from that incident (#207)", async () => {
    const a = await declareInChannel("CV gift card timeouts");
    const b = await declareInChannel("CV pickup orders stuck");
    slack.posted.length = 0;
    const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> what is the latest on ${b.incidentId}?`, "U_SUP"), env as any);
    expect(res).toMatchObject({ action: "answered", incidentId: b.incidentId, intent: "other-incident" });
    const reply = slack.posted.find((p) => p.channel === a.channelId);
    expect(reply?.text).toContain("<@U_SUP>");
    expect(reply?.text).toContain(b.incidentId);
    expect(reply?.text).toContain(`<#${b.channelId}>`);
    expect(slack.posted.some((p) => p.channel === b.channelId)).toBe(false);
  });

  it("a question comparing this incident with ANOTHER one gets both records, each labelled (#300)", async () => {
    const a = await declareInChannel("CV kiosk payments failing");
    const b = await declareInChannel("CV receipt emails late");
    await new D1Db(env.DB).run(
      "INSERT OR IGNORE INTO incident_roles (incident_id, role, slack_user_id) VALUES (?, 'engineering_lead', 'U_HOMELEAD')",
      [a.incidentId],
    );
    const fake = new FakeIncidentAnswerer();
    __setIncidentAnswerer(() => fake);
    slack.posted.length = 0;
    const res = await routeSlackEvent(
      mention(a.channelId, `<@U_BOT> is this related to ${b.incidentId}? who leads each?`, "U_SUP"),
      env as any,
    );
    expect(res).toMatchObject({ action: "answered", incidentId: b.incidentId, intent: "other-incident" });
    // The model is asked about the named incident and is given the channel's own one too.
    expect(fake.calls).toHaveLength(1);
    const ctx = fake.calls[0].ctx;
    expect(ctx.incidentId).toBe(b.incidentId);
    expect(ctx.askedFrom).toMatchObject({ incidentId: a.incidentId, name: "CV kiosk payments failing" });
    expect(ctx.askedFrom?.roles.map((r) => r.holder)).toContain("U_HOMELEAD");
    const prompt = renderContext(ctx);
    expect(prompt).toContain(`Incident ${b.incidentId}:`);
    expect(prompt).toContain(`Incident ${a.incidentId}:`);
    expect(prompt.indexOf("THE INCIDENT ASKED ABOUT")).toBeLessThan(prompt.indexOf(`Incident ${b.incidentId}:`));
    expect(prompt.indexOf("THIS INCIDENT")).toBeLessThan(prompt.indexOf(`Incident ${a.incidentId}:`));
    // The reply covers both, still points at the other channel, and posts nothing there.
    const reply = slack.posted.find((p) => p.channel === a.channelId);
    expect(reply?.text).toContain(a.incidentId);
    expect(reply?.text).toContain("<@U_HOMELEAD>");
    expect(reply?.text).toContain(`<#${b.channelId}>`);
    expect(slack.posted.some((p) => p.channel === b.channelId)).toBe(false);
  });

  it("a question naming THIS incident first and another second still gets both records (#479)", async () => {
    const a = await declareInChannel("CV tills offline");
    const b = await declareInChannel("CV card terminals slow");
    const fake = new FakeIncidentAnswerer();
    __setIncidentAnswerer(() => fake);
    slack.posted.length = 0;
    const res = await routeSlackEvent(
      mention(a.channelId, `<@U_BOT> does ${a.incidentId} share a cause with ${b.incidentId}? what is each one's severity?`, "U_SUP"),
      env as any,
    );
    expect(res).toMatchObject({ action: "answered", incidentId: b.incidentId, intent: "other-incident" });
    expect(fake.calls).toHaveLength(1);
    const ctx = fake.calls[0].ctx;
    expect(ctx.incidentId).toBe(b.incidentId);
    expect(ctx.askedFrom).toMatchObject({ incidentId: a.incidentId, inChannel: true });
    const reply = slack.posted.find((p) => p.channel === a.channelId);
    expect(reply?.text).toContain(a.incidentId);
    expect(reply?.text).toContain(b.incidentId);
    expect(reply?.text).toContain(`<#${b.channelId}>`);
    expect(slack.posted.some((p) => p.channel === b.channelId)).toBe(false);
  });

  it("outside any incident channel, a question naming two incidents gets both records (#479)", async () => {
    const a = await declareInChannel("CV menu sync failing");
    const b = await declareInChannel("CV vouchers not applying");
    const fake = new FakeIncidentAnswerer();
    __setIncidentAnswerer(() => fake);
    for (const q of [`what's the status of ${a.incidentId} and ${b.incidentId}?`, `is ${a.incidentId} or ${b.incidentId} more severe?`]) {
      slack.posted.length = 0;
      fake.calls.length = 0;
      const res = await routeSlackEvent(mention("C_DECLARE", `<@U_BOT> ${q}`, "U_SUP"), env as any);
      expect(res, q).toMatchObject({ action: "answered", incidentId: a.incidentId, intent: "outside-incident" });
      expect(fake.calls, q).toHaveLength(1);
      const ctx = fake.calls[0].ctx;
      expect(ctx.incidentId).toBe(a.incidentId);
      expect(ctx.askedFrom).toMatchObject({ incidentId: b.incidentId, inChannel: false, name: "CV vouchers not applying" });
      const prompt = renderContext(ctx);
      expect(prompt).toContain(`Incident ${a.incidentId}:`);
      expect(prompt).toContain(`Incident ${b.incidentId}:`);
      expect(prompt).toContain("THE OTHER INCIDENT NAMED IN THE QUESTION");
      // Neither is "this" incident: the question was not asked in either channel.
      expect(prompt).not.toContain("THIS INCIDENT");
      const reply = slack.posted.find((p) => p.channel === "C_DECLARE");
      expect(reply?.text).toContain("<@U_SUP>");
      expect(reply?.text).toContain(a.incidentId);
      expect(reply?.text).toContain(b.incidentId);
      expect(reply?.text).not.toContain("This incident");
      expect(reply?.text).toContain(`<#${a.channelId}>`);
      expect(reply?.text).toContain(`<#${b.channelId}>`);
      expect(slack.posted.some((p) => p.channel === a.channelId || p.channel === b.channelId)).toBe(false);
    }
  });

  it("a question in an incident's own channel carries no second incident (#300)", async () => {
    const a = await declareInChannel("CV single record question");
    const fake = new FakeIncidentAnswerer();
    __setIncidentAnswerer(() => fake);
    await routeSlackEvent(mention(a.channelId, "<@U_BOT> who is the engineering lead?"), env as any);
    expect(fake.calls.at(-1)?.ctx.askedFrom).toBeUndefined();
    expect(renderContext(fake.calls.at(-1)!.ctx)).not.toContain("THIS INCIDENT");
  });

  it("@bot 'what other incidents are open?' inside an incident channel lists the others, not this one (#299)", async () => {
    const a = await declareInChannel("CV checkout errors");
    const b = await declareInChannel("CV loyalty points late");
    for (const q of ["what other incidents are open right now?", "are there any other open incidents at the moment?"]) {
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> ${q}`, "U_SUP"), env as any);
      expect(res).toMatchObject({ action: "answered", incidentId: a.incidentId, intent: "other-open-incidents" });
      const reply = slack.posted.find((p) => p.channel === a.channelId);
      expect(reply?.text).toContain("<@U_SUP>");
      expect(reply?.text).toContain("other incident");
      expect(reply?.text).toContain(b.incidentId);
      expect(reply?.text).toContain(`<#${b.channelId}>`);
      // This channel's own incident is not listed as one of the "others".
      expect(reply?.text).not.toContain(`<#${a.channelId}>`);
      expect(slack.posted.some((p) => p.channel === b.channelId)).toBe(false);
    }
  });

  it("isOtherIncidentsQuestion matches the general question only (#299)", () => {
    for (const yes of [
      "<@U_BOT> what other incidents are open right now?",
      "are there any other open incidents at the moment?",
      "how many incidents are open",
      "do we have other incidents going on?",
      "is anything else going on right now?",
      "any other active incidents?",
    ]) {
      expect(isOtherIncidentsQuestion(yes), yes).toBe(true);
    }
    for (const no of [
      "is this incident still open?",
      "what's the status?",
      "is anything else going on with the database?",
      "is this related to INC-12 or other incidents?",
      "other incidents are open, noting for the record",
      "who is the engineering lead?",
    ]) {
      expect(isOtherIncidentsQuestion(no), no).toBe(false);
    }
  });

  async function snapshot(incidentId: string) {
    const db = new D1Db(env.DB);
    const inc = await db.get<{ severity: string | null; status: string }>("SELECT severity, status FROM incidents WHERE id = ?", [incidentId]);
    const updates = await db.all<{ body: string }>("SELECT body FROM incident_updates WHERE incident_id = ?", [incidentId]);
    return { ...inc, updates: updates.length, resolve: await getResolutionRequest(env as any, incidentId) };
  }

  it("a command naming ANOTHER incident inside an incident channel changes nothing and points at its channel (#323)", async () => {
    const a = await declareInChannel("CV own incident");
    const b = await declareInChannel("CV other incident");
    const before = { a: await snapshot(a.incidentId), b: await snapshot(b.incidentId) };
    for (const cmd of [
      `update ${b.incidentId}: rolled back the payments deploy`,
      `resolve ${b.incidentId}`,
      `set ${b.incidentId} to sev1`,
      `status of ${b.incidentId.toLowerCase()} is now monitoring`,
      `this is sev1 like ${b.incidentId}`,
    ]) {
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> ${cmd}`, "U_ENG"), env as any);
      expect(res, cmd).toMatchObject({ action: "answered", incidentId: a.incidentId, intent: "other-incident-command" });
      const reply = slack.posted.find((p) => p.channel === a.channelId);
      expect(reply?.text, cmd).toContain("<@U_ENG>");
      expect(reply?.text, cmd).toContain("didn't change anything");
      expect(reply?.text, cmd).toContain(`<#${b.channelId}>`);
      expect(slack.posted.some((p) => p.channel === b.channelId), cmd).toBe(false);
      expect(await snapshot(a.incidentId), cmd).toEqual(before.a);
      expect(await snapshot(b.incidentId), cmd).toEqual(before.b);
    }
  });

  it("asksForSeveralIncidents: commands for both or all incidents, not talk about them (#751)", () => {
    for (const yes of [
      "set both incidents to sev2",
      "mark both incidents as identified",
      "resolve both incidents",
      "please resolve all open incidents",
      "can you set all of the incidents to sev1?",
      "raise the severity of both incidents",
      "set severity to sev2 on both incidents",
      "escalate to <@UA> for both incidents",
      "set both to sev2",
      "mark both as monitoring",
      "resolve both",
      "close every incident",
      "both incidents are now monitoring",
      "set severity to sev2, and resolve both incidents",
      // Without the word "incidents" (#769).
      "make both of them sev2",
      "make both sev2",
      "make them both a sev2",
      "set both of these to sev2",
      "set all of them to monitoring",
      "mark both of them as identified",
      "mark them both resolved",
      "make both of them support only",
      "resolve both of them",
      "close all of them",
      "raise the severity of both of them",
      "raise the severity of both to sev1",
      "escalate both of them to <@UA>",
      "set severity to sev2 on both of them",
      "page <@UA> for both of them",
    ]) {
      expect(asksForSeveralIncidents(yes), yes).toBe(true);
    }
    for (const no of [
      "set severity to sev2",
      "set severity to sev2, both regions are down",
      "both regions are down",
      "set status to identified: both incidents share a cause",
      "set status to identified: resolve both incidents next",
      "set status to identified and update: set both incidents to sev2 earlier",
      "update: resolve both incidents",
      "escalate to <@UA> because both incidents are getting worse",
      "resolve both database errors",
      "set the severity to sev2 for both regions",
      "both incidents are caused by the same deploy",
      "update: make both of them sev2",
      "set status to identified: make both of them sev2 next",
      "set severity to sev2, both of them are down",
      "resolve both of these database errors",
      "make both of these components bigger",
      "set severity to sev2 for both of these regions",
      "both of them are down",
    ]) {
      expect(asksForSeveralIncidents(no), no).toBe(false);
    }
    // Pasted output can't make the patterns slow.
    const t = Date.now();
    asksForSeveralIncidents("set " + "both of the ".repeat(240));
    asksForSeveralIncidents("set them " + "both of them ".repeat(230));
    asksForSeveralIncidents("make both of them" + " ".repeat(2900) + "x");
    asksForSeveralIncidents("and ".repeat(740));
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it("asksForTheOtherIncident: commands about the other incident, not talk about it (#768)", () => {
    for (const yes of [
      "mark the other incident as identified",
      "set the other incident to sev2",
      "resolve the other incident",
      "please set the other one to sev1",
      "raise the severity of the other incident",
      "set severity to sev2 on the other incident",
      "set severity to sev2, and resolve the other one",
      "cancel the resolve for the other incident",
      "don't resolve the other one yet",
      "lower the severity of the other incident",
      "summarize the other incident",
      "give me a summary of the other one",
    ]) {
      expect(asksForTheOtherIncident(yes), yes).toBe(true);
    }
    for (const no of [
      "set severity to sev2",
      "the other incident is also affected",
      "set status to identified: the other incident has the same cause",
      "update: resolve the other incident",
      "resolve the other database",
      "escalate to <@UA> because the other incident got worse",
    ]) {
      expect(asksForTheOtherIncident(no), no).toBe(false);
    }
  });

  it("a command about 'the other incident' changes nothing and points to the other channels (#768)", async () => {
    const a = await declareInChannel("CV other own");
    const b = await declareInChannel("CV other target");
    const beforeA = await snapshot(a.incidentId);
    const beforeB = await snapshot(b.incidentId);
    for (const cmd of ["set the other incident to sev2", "mark the other incident as identified", "resolve the other incident"]) {
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> ${cmd}`, "U_ENG"), env as any);
      expect(res, cmd).toMatchObject({ action: "answered", incidentId: a.incidentId, intent: "other-incident-command" });
      const notices = slack.posted.filter((p) => p.text.includes("the other incident"));
      expect(notices, cmd).toHaveLength(1);
      expect(notices[0].text).toContain(`${b.incidentId} in <#${b.channelId}>`);
      expect(await snapshot(a.incidentId), cmd).toEqual(beforeA);
      expect(await snapshot(b.incidentId), cmd).toEqual(beforeB);
    }
  });

  it("outside any incident channel, a summary request naming an incident is answered like a question (#801)", async () => {
    const a = await declareInChannel("CV outside sum one");
    const b = await declareInChannel("CV outside sum two");
    const beforeA = await snapshot(a.incidentId);
    const beforeB = await snapshot(b.incidentId);
    const fake = new FakeIncidentAnswerer();
    __setIncidentAnswerer(() => fake);
    for (const [q, both] of [
      [`summarize ${a.incidentId}`, false],
      [`give me a summary of ${a.incidentId}`, false],
      [`summarize ${a.incidentId} and ${b.incidentId}`, true],
    ] as const) {
      slack.posted.length = 0;
      fake.calls.length = 0;
      const res = await routeSlackEvent(mention("C_DECLARE", `<@U_BOT> ${q}`, "U_SUP"), env as any);
      expect(res, q).toMatchObject({ action: "answered", incidentId: a.incidentId, intent: "outside-incident" });
      expect(fake.calls, q).toHaveLength(1);
      expect(fake.calls[0].ctx.incidentId, q).toBe(a.incidentId);
      expect(fake.calls[0].ctx.askedFrom?.incidentId, q).toBe(both ? b.incidentId : undefined);
      const reply = slack.posted.find((p) => p.channel === "C_DECLARE");
      expect(reply?.text, q).not.toContain("didn't change anything");
      expect(reply?.text, q).toContain(`<#${a.channelId}>`);
      if (both) expect(reply?.text, q).toContain(`<#${b.channelId}>`);
      expect(slack.posted.some((p) => p.channel === a.channelId || p.channel === b.channelId), q).toBe(false);
    }
    // A real command is still refused, and nothing above changed either record.
    slack.posted.length = 0;
    fake.calls.length = 0;
    await routeSlackEvent(mention("C_DECLARE", `<@U_BOT> set ${a.incidentId} to sev2`, "U_SUP"), env as any);
    expect(fake.calls).toHaveLength(0);
    expect(slack.posted.find((p) => p.channel === "C_DECLARE")?.text).toContain("didn't change anything");
    expect(await snapshot(a.incidentId)).toEqual(beforeA);
    expect(await snapshot(b.incidentId)).toEqual(beforeB);
  });

  it("a summary or question about 'the other incident' lists the other incidents, never this one's summary (#785)", async () => {
    const a = await declareInChannel("CV sum own");
    const b = await declareInChannel("CV sum target");
    const beforeA = await snapshot(a.incidentId);
    for (const cmd of ["summarize the other incident", "who is leading the other one?", "give me a summary of the other one"]) {
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> ${cmd}`, "U_ENG"), env as any);
      expect(res, cmd).toMatchObject({ action: "answered", incidentId: a.incidentId, intent: "other-incident-command" });
      const reply = slack.posted.find((p) => p.channel === a.channelId);
      expect(reply?.text, cmd).toContain(b.channelId);
      expect(await snapshot(a.incidentId), cmd).toEqual(beforeA);
    }
  });

  it("cancel-resolve and severity-step commands naming another incident change nothing here (#784)", async () => {
    const a = await declareInChannel("CV cancel own");
    const b = await declareInChannel("CV cancel target");
    const beforeA = await snapshot(a.incidentId);
    const beforeB = await snapshot(b.incidentId);
    for (const cmd of [
      `don't resolve ${b.incidentId} yet, it's still failing`,
      `cancel the resolve on ${b.incidentId}`,
      "cancel the resolve for the other incident",
      `lower the severity of ${b.incidentId}`,
      "lower the severity of the other incident",
    ]) {
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> ${cmd}`, "U_ENG"), env as any);
      expect(res, cmd).toMatchObject({ action: "answered", incidentId: a.incidentId, intent: "other-incident-command" });
      const reply = slack.posted.find((p) => p.channel === a.channelId);
      expect(reply?.text, cmd).not.toContain("Resolve request cancelled");
      expect(reply?.text, cmd).not.toContain("already the");
      expect(reply?.text, cmd).toContain(b.channelId);
      expect(await snapshot(a.incidentId), cmd).toEqual(beforeA);
      expect(await snapshot(b.incidentId), cmd).toEqual(beforeB);
    }
  });

  it("a command for BOTH incidents changes this one and says the other was left alone (#751)", async () => {
    const a = await declareInChannel("CV both own");
    const b = await declareInChannel("CV both other");
    const before = await snapshot(b.incidentId);
    for (const [cmd, intent] of [
      ["set both incidents to sev2", "severity"],
      ["mark both incidents as identified", "status"],
      ["resolve both incidents", "resolve"],
      // Already at SEV2: nothing changes here, and the note is still sent (#769).
      ["make both of them sev2", "severity"],
      ["mark both of them as monitoring", "status"],
    ]) {
      slack.posted.length = 0;
      const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> ${cmd}`, "U_ENG"), env as any);
      expect(res, cmd).toMatchObject({ action: "mention-actioned", incidentId: a.incidentId, intent });
      const notices = slack.posted.filter((p) => p.text.includes(`only covered ${a.incidentId}`));
      expect(notices, cmd).toHaveLength(1);
      expect(notices[0].channel).toBe(a.channelId);
      expect(notices[0].text).toContain(`${b.incidentId} in <#${b.channelId}>`);
      expect(await snapshot(b.incidentId), cmd).toEqual(before);
    }
    expect(await snapshot(a.incidentId)).toMatchObject({ severity: "sev2", status: "monitoring" });
  });

  it("no left-alone note for a command about this incident, or an update that mentions both (#751)", async () => {
    const a = await declareInChannel("CV both none");
    await declareInChannel("CV both none other");
    slack.posted.length = 0;
    for (const cmd of ["set severity to sev2", "update: resolve both incidents once the vendor replies"]) {
      await routeSlackEvent(mention(a.channelId, `<@U_BOT> ${cmd}`), env as any);
    }
    expect(slack.posted.some((p) => p.text.includes("only covered"))).toBe(false);
  });

  it("no left-alone note when no other incident is open (#751)", async () => {
    const a = await declareInChannel("CV both alone");
    const db = new D1Db(env.DB);
    const open = await db.all<{ id: string; status: string }>("SELECT id, status FROM incidents WHERE status != 'resolved' AND id != ?", [a.incidentId]);
    for (const o of open) await db.run("UPDATE incidents SET status = 'resolved' WHERE id = ?", [o.id]);
    slack.posted.length = 0;
    await routeSlackEvent(mention(a.channelId, "<@U_BOT> set both incidents to sev2"), env as any);
    for (const o of open) await db.run("UPDATE incidents SET status = ? WHERE id = ?", [o.status, o.id]);
    expect((await snapshot(a.incidentId)).severity).toBe("sev2");
    expect(slack.posted.some((p) => p.text.includes("only covered"))).toBe(false);
  });

  it("commands naming the channel's OWN incident, or an id that is no incident, still work (#323)", async () => {
    const a = await declareInChannel("CV own id command");
    await declareInChannel("CV bystander");
    const sev = await routeSlackEvent(mention(a.channelId, `<@U_BOT> set ${a.incidentId} to sev1`), env as any);
    expect(sev).toMatchObject({ action: "mention-actioned", intent: "severity" });
    expect((await snapshot(a.incidentId)).severity).toBe("sev1");
    const upd = await routeSlackEvent(mention(a.channelId, "<@U_BOT> update: vendor ticket INC-999999 raised"), env as any);
    expect(upd).toMatchObject({ action: "mention-actioned", intent: "update" });
    const res = await routeSlackEvent(mention(a.channelId, `<@U_BOT> resolve ${a.incidentId.toLowerCase()}`), env as any);
    expect(res).toMatchObject({ action: "mention-actioned", intent: "resolve" });
  });

  it("an explicit update whose BODY mentions another incident is still posted here (#323)", async () => {
    const a = await declareInChannel("CV update mentions other");
    const b = await declareInChannel("CV the other one");
    const res = await routeSlackEvent(
      mention(a.channelId, `<@U_BOT> update: same root cause as ${b.incidentId}, rolling back`),
      env as any,
    );
    expect(res).toMatchObject({ action: "mention-actioned", incidentId: a.incidentId, intent: "update" });
    const updates = await new D1Db(env.DB).all<{ body: string }>("SELECT body FROM incident_updates WHERE incident_id = ?", [a.incidentId]);
    expect(updates.some((u) => u.body.endsWith(`same root cause as ${b.incidentId}, rolling back`))).toBe(true);
    expect((await snapshot(b.incidentId)).updates).toBe(0);
  });

  it("plain chat about resolving ANOTHER incident does not offer to resolve this one (#323)", async () => {
    const a = await declareInChannel("CV chat resolve own");
    const b = await declareInChannel("CV chat resolve other");
    slack.ephemeral.length = 0;
    const msg = (text: string) =>
      ({ type: "event_callback", event: { type: "message", channel: a.channelId, user: "U_ENG", text } }) as Parameters<typeof routeSlackEvent>[0];
    const res = await routeSlackEvent(msg(`can we resolve the ${b.incidentId} incident?`), env as any);
    expect(res).toMatchObject({ action: "ignored", incidentId: a.incidentId });
    expect(slack.ephemeral.at(-1)?.text).toContain(`<#${b.channelId}>`);
    const own = await routeSlackEvent(msg(`let's resolve the incident ${a.incidentId}`), env as any);
    expect(own.action).toBe("confirm-prompted");
  });

  it("a question naming its OWN incident in its channel is answered as usual (#207)", async () => {
    const { incidentId, channelId } = await declareInChannel("CV own id question");
    const res = await routeSlackEvent(mention(channelId, `<@U_BOT> what is the latest on ${incidentId}?`), env as any);
    expect(res).toMatchObject({ action: "answered", incidentId, intent: "answer" });
  });

  it("@bot naming an unknown incident from an UNMAPPED channel says so (#148)", async () => {
    slack.posted.length = 0;
    await routeSlackEvent(mention("C_DECLARE", "<@U_BOT> what's the status of INC-999999?"), env as any);
    expect(slack.posted.find((p) => p.channel === "C_DECLARE")?.text).toContain("can't find INC-999999");
  });

  it("a plain message in an UNMAPPED channel stays ignored", async () => {
    slack.posted.length = 0;
    const res = await routeSlackEvent(
      { type: "event_callback", event: { type: "message", channel: "C_RANDOM", user: "U_DEN", text: "update please" } } as Parameters<typeof routeSlackEvent>[0],
      env as any,
    );
    expect(res.action).toBe("ignored");
    expect(slack.posted).toHaveLength(0);
  });
});

describe("a command missing what it needs gets a reply, not silence (#453)", () => {
  let slack: FakeSlackClient;
  beforeEach(() => {
    slack = new FakeSlackClient();
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
    __setRouterSlackClient(() => slack);
    __setIncidentAnswerer(() => new FakeIncidentAnswerer());
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setRouterSlackClient(undefined);
    __setIntentClassifier(undefined);
    __setIncidentAnswerer(undefined);
    for (const t of ["incident_updates", "incident_roles", "incident_channels", "incidents"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  function mention(channel: string, text: string) {
    return { type: "event_callback", event: { type: "app_mention", channel, user: "U_DEN", text, ts: "1700000000.000100" } } as Parameters<typeof routeSlackEvent>[0];
  }

  for (const [action, typed, expected] of [
    ["escalate", "<@U_BOT> escalate to <!here>", "Who should I page?"],
    ["escalate", "<@U_BOT> page the database team please", "Nobody was paged."],
    ["status", "<@U_BOT> set the status", "Which status?"],
    ["severity", "<@U_BOT> change the severity", "Which severity?"],
    ["route", "<@U_BOT> change the routing", "Support only or needs Engineering?"],
  ] as const) {
    it(`${action} with nothing to act on: "${typed}"`, async () => {
      __setIntentClassifier(() => ({ classify: async () => ({ action }) }));
      const { incidentId, channelId } = await declareIncident(env as any, `Missing ${action} ${typed.length}`);
      const before = slack.posted.length;
      const res = await routeSlackEvent(mention(channelId, typed), env as any);
      expect(res).toMatchObject({ action: "answered", incidentId, intent: `${action}-missing` });
      const replies = slack.posted.slice(before).filter((p) => p.channel === channelId);
      expect(replies).toHaveLength(1);
      expect(replies[0].text).toContain("<@U_DEN>");
      expect(replies[0].text).toContain(expected);
      // In a thread under the question, and no DM was sent to anyone.
      expect(replies[0].threadTs).toBe("1700000000.000100");
      expect(slack.posted.slice(before).every((p) => p.channel === channelId)).toBe(true);
    });
  }

  it("a model target that isn't a Slack user id is not paged", async () => {
    const { userIdTarget } = await import("../src/incidents/intent");
    expect(userIdTarget("U123ABC")).toBe("U123ABC");
    expect(userIdTarget("<@U123ABC|den>")).toBe("U123ABC");
    expect(userIdTarget("here")).toBeUndefined();
    expect(userIdTarget("<!here>")).toBeUndefined();
    expect(userIdTarget("database team")).toBeUndefined();
    expect(userIdTarget("#infra")).toBeUndefined();
    expect(userIdTarget(undefined)).toBeUndefined();
  });
});
