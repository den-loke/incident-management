import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { dashboardBlocks } from "../src/incidents/dashboard";
import { __setNotifierSlackClient, notifyPromotion } from "../src/oncall/notifier";
import { __setRolesSlackClient, postRolesPanel } from "../src/roles/service";
import { suggestPostmortemPublish } from "../src/postmortem/suggest";
import { PostmortemStore } from "../src/postmortem/store";
import { D1Db } from "../src/status/d1";
import type { Env } from "../src/env";

const ID = "INC-web-links";
const appEnv = () => ({ ...env, APP_BASE_URL: "https://dash.example.com/" }) as unknown as Env;
const LINK = `https://dash.example.com/incidents/${ID}`;

describe("canonical Slack web links", () => {
  afterEach(async () => {
    __setNotifierSlackClient(undefined);
    __setRolesSlackClient(undefined);
    for (const table of ["incident_suggestions", "postmortems", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${table} WHERE incident_id = ?`).bind(ID).run();
    }
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(ID).run();
  });

  it("uses a path URL in the pinned dashboard", () => {
    const blocks = dashboardBlocks({
      incidentId: ID, name: "Test", status: "investigating", severity: "sev3",
      routingPath: "internal", holders: {}, appBaseUrl: appEnv().APP_BASE_URL,
    });
    expect(JSON.stringify(blocks)).toContain(LINK);
    expect(JSON.stringify(blocks)).not.toContain("?incident=");
  });

  it("uses a path URL in role panels and promotion notices", async () => {
    const slack = new FakeSlackClient(false);
    __setRolesSlackClient(() => slack);
    __setNotifierSlackClient(() => slack);
    await postRolesPanel(appEnv(), ID, "C_TEST");
    await notifyPromotion(appEnv(), "C_PAGE", "C_TEST", ID);
    expect(JSON.stringify(slack.postedBlocks)).toContain(LINK);
    expect(JSON.stringify(slack.posted)).toContain(LINK);
    expect(JSON.stringify([slack.postedBlocks, slack.posted])).not.toContain("?incident=");
  });

  it("uses a path URL in post-mortem review suggestions", async () => {
    await env.DB.prepare("INSERT INTO incidents (id, name, status) VALUES (?, 'Web links', 'resolved')").bind(ID).run();
    await env.DB.prepare("INSERT INTO incident_channels (incident_id, channel, do_id) VALUES (?, 'C_TEST', ?)").bind(ID, ID).run();
    await new PostmortemStore(new D1Db(env.DB)).saveDraft(ID, {
      summary: "s", impact: "i", root_cause: "r", contributing_factors: "c", action_items: [],
    });
    const slack = new FakeSlackClient(false);
    await suggestPostmortemPublish(appEnv(), slack, ID);
    expect(slack.posted[0].text).toContain(`<${LINK}|Review the draft>`);
  });
});
