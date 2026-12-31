import { env } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { escapeMrkdwn, neutralizeBroadcasts, unescapeSlackAmp, unescapeSlackText } from "../src/slack/escape";
import { dashboardText } from "../src/incidents/dashboard";
import { confirmResolveBlocks } from "../src/incidents/jointResolve";

const INCIDENT_ID = "inc_escape_test_1";

describe("escape helpers", () => {
  it("escapeMrkdwn escapes &, < and >", () => {
    expect(escapeMrkdwn("<!channel> a & b > c")).toBe("&lt;!channel&gt; a &amp; b &gt; c");
  });

  it("neutralizeBroadcasts defuses channel/here/everyone but keeps user and channel mentions", () => {
    const out = neutralizeBroadcasts("<!channel> <!here|here> <!EVERYONE> ping <@U123> in <#C456>");
    expect(out).not.toMatch(/<!(channel|here|everyone)/i);
    expect(out).toContain("<@U123>");
    expect(out).toContain("<#C456>");
  });

  it("neutralizeBroadcasts defuses user-group mentions", () => {
    const out = neutralizeBroadcasts("<!subteam^S123|@eng> and <!subteam^S456> look, <@U123> too");
    expect(out).not.toContain("<!subteam");
    expect(out).toContain("@\u200beng");
    expect(out).toContain("@\u200bteam");
    expect(out).toContain("<@U123>");
  });

  it("dashboard fallback text escapes the incident name", () => {
    const text = dashboardText({
      incidentId: "INC-1", name: "<!channel> DB down", status: "investigating", severity: "sev3",
      routingPath: "internal", holders: {},
    } as Parameters<typeof dashboardText>[0]);
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("&lt;!channel&gt; DB down");
  });

  it("resolve-request note can't broadcast", () => {
    const blocks = confirmResolveBlocks("U1", "fixed <!here>");
    expect(JSON.stringify(blocks)).not.toContain("<!here>");
  });
});

describe("incident channel posts", () => {
  let slack: FakeSlackClient;
  beforeEach(() => {
    slack = new FakeSlackClient();
    __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  });
  afterEach(() => __resetIncidentClientOverrides());
  afterAll(async () => {
    for (const t of ["incident_messages", "incident_updates", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(INCIDENT_ID).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(INCIDENT_ID).run();
  });

  it("a declared incident named or described with <!channel> pings nobody", async () => {
    const stub = env.INCIDENT.get(env.INCIDENT.idFromName(INCIDENT_ID));
    const res = await stub.fetch(new Request("https://do/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cmd: "declare", id: INCIDENT_ID, name: "<!channel> test", body: "<!channel> everyone look" }),
    }));
    expect(res.ok).toBe(true);
    const everything = JSON.stringify([slack.posted, slack.postedBlocks]);
    expect(everything).not.toMatch(/<!(channel|here|everyone)/);
  });
});

describe("unescapeSlackText (#359)", () => {
  it("decodes Slack's three entities, &amp; last", () => {
    expect(unescapeSlackText("Ember &amp; Oak")).toBe("Ember & Oak");
    expect(unescapeSlackText("a &lt;b&gt; c")).toBe("a <b> c");
    expect(unescapeSlackText("typed &amp;lt; literally")).toBe("typed &lt; literally");
  });
  it("round-trips with escapeMrkdwn", () => {
    for (const t of ["Fish & chips", "<!channel> & co", "a &lt; b"]) expect(unescapeSlackText(escapeMrkdwn(t))).toBe(t);
  });
});

describe("unescapeSlackAmp (#361)", () => {
  it("decodes &amp; only, never creating < or >", () => {
    expect(unescapeSlackAmp("Fish &amp; chips")).toBe("Fish & chips");
    expect(unescapeSlackAmp("a &lt;b&gt; c")).toBe("a &lt;b&gt; c");
    expect(unescapeSlackAmp("typed &amp;lt; and &amp;gt; and &amp;amp;")).toBe("typed &amp;lt; and &amp;gt; and &amp;amp;");
    expect(unescapeSlackAmp("<@U123> &amp; <#C1|ops>")).toBe("<@U123> & <#C1|ops>");
  });
});

// #760: the card must not point the requester at their own role.
import { confirmerHint } from "../src/incidents/jointResolve";
describe("confirmerHint", () => {
  it("suggests the Engineering Lead when the Customer Support Lead requested", () => {
    const t = confirmerHint("UCS", { customer_support_lead: "UCS", engineering_lead: "UENG" });
    expect(t).toContain("Engineering Lead");
    expect(t).not.toContain("Customer Support Lead");
  });
  it("says just a different person when the requester is the only lead", () => {
    expect(confirmerHint("UCS", { customer_support_lead: "UCS" })).toBe("A different person should confirm.");
  });
  it("suggests the Customer Support Lead when Engineering requested", () => {
    expect(confirmerHint("UENG", { engineering_lead: "UENG", customer_support_lead: "UCS" })).toContain("Customer Support Lead");
  });
  it("keeps the old wording without role info", () => {
    expect(confirmerHint("U1")).toContain("ideally the Customer Support Lead");
  });
});
