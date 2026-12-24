// Web display + Slack reply fixes from exploratory testing: #159 (raw Slack
// formatting on the web), #160 (external incidents: no Engineering Lead claim),
// #149 (reply to an invalid severity level).
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { slackToSegments, slackToPlain } from "../web/src/lib/slackText";
import { invalidSeverityLevel, invalidSeverityReply, __setIntentClassifier, FakeIntentClassifier } from "../src/incidents/intent";
import { routeSlackEvent, __setRouterSlackClient } from "../src/slack/eventRouter";
import { claimRole, notApplicableText, __setRolesSlackClient } from "../src/roles/service";
import { RoleStore } from "../src/roles/store";
import { D1Db } from "../src/status/d1";
import { FakeSlackClient } from "../src/clients/fakeSlack";

describe("slackToSegments (#159)", () => {
  it("renders emoji shortcodes and bold", () => {
    const segs = slackToSegments(":white_check_mark: *Incident resolved.* false alarm");
    expect(segs).toEqual([
      { text: "✅ " },
      { text: "Incident resolved.", bold: true },
      { text: " false alarm" },
    ]);
  });

  it("resolves mentions, falling back to the id", () => {
    expect(slackToPlain("<@U0BU9BJDUG7> set severity to sev1", { U0BU9BJDUG7: "Incidents" }))
      .toBe("@Incidents set severity to sev1");
    expect(slackToPlain("<@U0UNKNOWN1> hi")).toBe("@U0UNKNOWN1 hi");
  });

  it("handles italic, strike, code, nesting, links, channels and entities", () => {
    expect(slackToSegments("_maybe_ ~no~ `x*y*z`")).toEqual([
      { text: "maybe", italic: true },
      { text: " " },
      { text: "no", strike: true },
      { text: " " },
      { text: "x*y*z", code: true },
    ]);
    expect(slackToSegments("*bold _both_*")).toEqual([
      { text: "bold ", bold: true },
      { text: "both", bold: true, italic: true },
    ]);
    expect(slackToPlain("<https://x.test/a|the runbook> in <#C123|inc-42> &amp; <!here>"))
      .toBe("the runbook in #inc-42 & @here");
  });

  it("keeps link URLs as href: labelled, bracketed and bare (#529)", () => {
    expect(slackToSegments("See <https://example.com/runbook|the runbook> and <https://example.com/dash>")).toEqual([
      { text: "See " },
      { text: "the runbook", href: "https://example.com/runbook" },
      { text: " and " },
      { text: "https://example.com/dash", href: "https://example.com/dash" },
    ]);
    expect(slackToSegments("Grafana dashboard: https://example.com/dash. Done")).toEqual([
      { text: "Grafana dashboard: " },
      { text: "https://example.com/dash", href: "https://example.com/dash" },
      { text: ". Done" },
    ]);
    expect(slackToSegments("<mailto:ops@example.com|mail ops>")).toEqual([
      { text: "mail ops", href: "mailto:ops@example.com" },
    ]);
  });

  it("decodes &amp; in hrefs and keeps formatting around links (#529)", () => {
    expect(slackToSegments("<https://x.test/?a=1&amp;b=2|q> https://x.test/p?c=3&amp;d=4")).toEqual([
      { text: "q", href: "https://x.test/?a=1&b=2" },
      { text: " " },
      { text: "https://x.test/p?c=3&d=4", href: "https://x.test/p?c=3&d=4" },
    ]);
    expect(slackToSegments("*see <https://x.test/a_b_c|runbook>*")).toEqual([
      { text: "see ", bold: true },
      { text: "runbook", bold: true, href: "https://x.test/a_b_c" },
    ]);
    // Underscores inside a bare URL are not italics.
    expect(slackToSegments("https://x.test/_a_/b")).toEqual([
      { text: "https://x.test/_a_/b", href: "https://x.test/_a_/b" },
    ]);
  });

  it("never links other schemes and ignores forged placeholders (#529)", () => {
    for (const t of ["<javascript:alert(1)|click>", "javascript:alert(1)", "<data:text/html,x|y>", "<ftp://x.test|f>"]) {
      expect(slackToSegments(t).some((s) => s.href)).toBe(false);
    }
    expect(slackToSegments("a\ue000b <https://x.test|x>")).toEqual([
      { text: "ab " },
      { text: "x", href: "https://x.test" },
    ]);
  });

  it("links URLs whatever the case of their scheme (#531)", () => {
    expect(slackToSegments("e HTTPS://EXAMPLE.NET/UP f")).toEqual([
      { text: "e " },
      { text: "HTTPS://EXAMPLE.NET/UP", href: "HTTPS://EXAMPLE.NET/UP" },
      { text: " f" },
    ]);
    expect(slackToSegments("e <HTTPS://EXAMPLE.NET/UP> f")).toEqual([
      { text: "e " },
      { text: "HTTPS://EXAMPLE.NET/UP", href: "HTTPS://EXAMPLE.NET/UP" },
      { text: " f" },
    ]);
    expect(slackToSegments("<Https://x.test/a|the doc>")).toEqual([{ text: "the doc", href: "Https://x.test/a" }]);
    expect(slackToSegments("<MAILTO:ops@example.com|mail ops>")).toEqual([
      { text: "mail ops", href: "MAILTO:ops@example.com" },
    ]);
    expect(slackToPlain("see <HTTPS://x.test|the doc>.")).toBe("see the doc.");
    for (const t of ["<JAVASCRIPT:alert(1)|click>", "JavaScript:alert(1)", "<FTP://x.test|f>"]) {
      expect(slackToSegments(t).some((s) => s.href)).toBe(false);
    }
  });

  it("leaves snake_case, arithmetic and unknown shortcodes alone", () => {
    expect(slackToPlain("call set_regions_now with 2*3*4 :custom_party:"))
      .toBe("call set_regions_now with 2*3*4 :custom_party:");
    expect(slackToSegments("call set_regions_now")).toEqual([{ text: "call set_regions_now" }]);
  });
});

describe("invalidSeverityLevel (#149)", () => {
  it("flags levels that don't exist", () => {
    expect(invalidSeverityLevel("<@U_BOT> set severity to sev7")).toBe("SEV7");
    expect(invalidSeverityLevel("<@U_BOT> severity: SEV-0")).toBe("SEV0");
    expect(invalidSeverityLevel("<@U_BOT> sev 9 please")).toBe("SEV9");
  });

  it("passes real levels and non-severity text", () => {
    for (const t of ["set severity to sev1", "severity: SEV-1", "set sev to 3", "this is sev2", "update please", "INC-7 is slow"]) {
      expect(invalidSeverityLevel(`<@U_BOT> ${t}`)).toBeNull();
    }
    // A correction that ends on a real level is left to the classifier.
    expect(invalidSeverityLevel("<@U_BOT> sev7, no wait, sev2")).toBeNull();
  });

  it("replies with the real levels in the channel and changes nothing", async () => {
    const slack = new FakeSlackClient();
    __setRouterSlackClient(() => slack);
    const classifier = new FakeIntentClassifier();
    __setIntentClassifier(() => classifier);
    try {
      await env.DB.prepare(
        "INSERT INTO incidents (id, name, status, severity, created_at) VALUES ('inc_sev7', 'Sev7', 'investigating', 'sev1', ?)",
      ).bind(new Date().toISOString()).run();
      await env.DB.prepare("INSERT INTO incident_channels (channel, incident_id, do_id) VALUES ('C_SEV7', 'inc_sev7', 'inc_sev7')").run();
      const res = await routeSlackEvent(
        { type: "event_callback", event: { type: "app_mention", channel: "C_SEV7", user: "U_DEN", text: "<@U_BOT> set severity to sev7" } } as Parameters<typeof routeSlackEvent>[0],
        env as any,
      );
      expect(res.action).toBe("answered");
      expect(res.intent).toBe("invalid-severity");
      expect(slack.posted).toEqual([
        expect.objectContaining({ channel: "C_SEV7", text: `<@U_DEN> ${invalidSeverityReply("SEV7")}` }),
      ]);
      expect(slack.posted[0].text).toContain("Severity is SEV1, SEV2 or SEV3.");
      expect(classifier.calls).toHaveLength(0);
      const updates = await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = 'inc_sev7'").first<{ n: number }>();
      expect(updates?.n).toBe(0);
    } finally {
      __setRouterSlackClient(undefined);
      __setIntentClassifier(undefined);
      await env.DB.prepare("DELETE FROM incident_channels WHERE incident_id = 'inc_sev7'").run();
      await env.DB.prepare("DELETE FROM incidents WHERE id = 'inc_sev7'").run();
    }
  });
});

describe("role claims follow the routing path (#160)", () => {
  let slack: FakeSlackClient;
  beforeEach(async () => {
    slack = new FakeSlackClient();
    __setRolesSlackClient(() => slack);
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, severity, routing_path, created_at) VALUES ('inc_ext', 'Partner down', 'investigating', 'sev3', 'external', ?), ('inc_int', 'Checkout 500s', 'investigating', 'sev3', 'internal', ?)",
    ).bind(now, now).run();
  });
  afterEach(async () => {
    __setRolesSlackClient(undefined);
    await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id IN ('inc_ext', 'inc_int')").run();
    await env.DB.prepare("DELETE FROM incident_roles WHERE incident_id IN ('inc_ext', 'inc_int')").run();
    await env.DB.prepare("DELETE FROM incidents WHERE id IN ('inc_ext', 'inc_int')").run();
  });

  it("refuses an Engineering Lead claim on an external incident, with an ephemeral", async () => {
    const out = await claimRole(env as any, "inc_ext", "C_EXT", "engineering_lead", "U_ENG");
    expect(out).toEqual({ kind: "not_applicable" });
    expect(await new RoleStore(new D1Db(env.DB)).list("inc_ext")).toHaveLength(0);
    expect(slack.ephemeral).toEqual([
      expect.objectContaining({ channel: "C_EXT", user: "U_ENG", text: notApplicableText("engineering_lead") }),
    ]);
    // It offers to switch to Full response and take the role (#366).
    expect(JSON.stringify(slack.ephemeral[0].blocks)).toContain("Switch to Full response and take Engineering Lead");
  });

  it("refuses any role claim on a resolved incident and leaves the record alone (#238)", async () => {
    await env.DB.prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = 'inc_int'").bind(new Date().toISOString()).run();
    const out = await claimRole(env as any, "inc_int", "C_INT", "customer_support_lead", "U_SUP");
    expect(out).toEqual({ kind: "resolved" });
    expect(await new RoleStore(new D1Db(env.DB)).list("inc_int")).toHaveLength(0);
    expect(slack.ephemeral).toHaveLength(1);
    expect(slack.ephemeral[0].text).toContain("already resolved");
  });

  it("still allows the Customer Support Lead on external, and both roles on internal", async () => {
    expect(await claimRole(env as any, "inc_ext", "C_EXT", "customer_support_lead", "U_SUP")).toEqual({ kind: "claimed" });
    expect(await claimRole(env as any, "inc_int", "C_INT", "engineering_lead", "U_ENG")).toEqual({ kind: "claimed" });
    expect(slack.ephemeral).toHaveLength(0);
  });
});
