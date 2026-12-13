import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setDashboardSlackClient, dashboardBlocks, dashboardText, topicText } from "../src/incidents/dashboard";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __resetRegionsCache, refreshRegions, regionsLabel, regionsMrkdwn } from "../src/incidents/regions";
import type { Env } from "../src/env";

// Issue #473: region labels are editable by any signed-in member (#465), so a
// label must reach Slack mrkdwn escaped, like component labels and incident
// names: "<!channel>" shows literally and pings nobody.

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";
const e = env as unknown as Env;
const NASTY = "<!channel> & *EU*";

async function cookie() {
  return `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U_ESC", team_id: TEAM, name: "Tester" }), SECRET)}`;
}
function call(method: string, path: string, c: string, body?: unknown) {
  return SELF.fetch(`https://example.com${path}`, {
    method,
    headers: { "content-type": "application/json", Cookie: c },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("region labels reach Slack escaped (#473)", () => {
  let dash: FakeSlackClient;
  beforeEach(async () => {
    await env.DB.prepare("UPDATE regions SET label = ? WHERE id = 'uk'").bind(NASTY).run();
    __resetRegionsCache();
    await refreshRegions(e, true);
    dash = new FakeSlackClient(false);
    __setIncidentClientOverrides({ slack: () => new FakeSlackClient(true), summarizer: () => new FakeSummarizer(true) });
    __setDashboardSlackClient(() => dash);
    __setStakeholderSlackClient(() => new FakeSlackClient(false));
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setDashboardSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    const mine = "SELECT id FROM incidents WHERE name LIKE 'ESC %'";
    for (const t of ["incident_roles", "incident_updates", "incident_channels", "audit_log"]) {
      const col = t === "audit_log" ? "target_id" : "incident_id";
      await env.DB.prepare(`DELETE FROM ${t} WHERE ${col} IN (${mine})`).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE name LIKE 'ESC %'").run();
    await env.DB.prepare("UPDATE regions SET label = 'UK' WHERE id = 'uk'").run();
    __resetRegionsCache();
    await refreshRegions(e, true);
  });

  it("keeps the plain label for text, escapes it for mrkdwn", () => {
    expect(regionsLabel(["au", "uk"])).toBe(`Australia, ${NASTY}`);
    expect(regionsMrkdwn(["au", "uk"])).toBe("Australia, &lt;!channel&gt; &amp; *EU*");
    expect(regionsMrkdwn([])).toBe("All regions");
  });

  it("the pinned dashboard, its fallback text and the topic don't carry a broadcast", () => {
    const s = {
      incidentId: "INC-1",
      name: "x",
      status: "investigating" as const,
      severity: "sev2" as const,
      routingPath: "internal" as const,
      holders: {},
      regions: ["uk"],
    };
    for (const text of [JSON.stringify(dashboardBlocks(s)), dashboardText(s), topicText(s)]) {
      expect(text).not.toContain("<!channel>");
      expect(text).toContain("&lt;!channel&gt;");
    }
  });

  it("the regions-changed notice shows the label literally", async () => {
    const c = await cookie();
    const res = await call("POST", "/api/incidents", c, { name: "ESC regions" });
    const { incidentId } = (await res.json()) as { incidentId: string };
    expect((await call("PUT", `/api/incidents/${incidentId}/regions`, c, { regions: ["uk"] })).status).toBe(200);
    const notice = dash.posted.find((p) => p.text.includes("Affected regions changed"));
    expect(notice?.text).toContain("to *&lt;!channel&gt; &amp; *EU**");
    expect(notice?.text).not.toContain("<!channel>");
    // The timeline note is plain text, so it keeps the label as typed.
    const note = await env.DB.prepare("SELECT body FROM incident_updates WHERE incident_id = ? AND body LIKE 'Affected regions%'")
      .bind(incidentId)
      .first<{ body: string }>();
    expect(note?.body).toBe(`Affected regions set to ${NASTY}.`);
  });
});
