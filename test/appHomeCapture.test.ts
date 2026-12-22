import { env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { publishHomeView, __setStakeholderSlackClient } from "../src/stakeholders/service";
import { withPracticeOverrides } from "../src/practice/api";
import type { Env } from "../src/env";

// App Home coverage for the scheduled E2E run (#552): a test-only capture of the
// last Home view published per user, read back through the practice API, and a
// token-gated per-request drills-only switch so the shared test Worker can be
// checked in both modes.
const E = env as unknown as Env;
const SIGNING = "e2e-signing-secret"; // vitest.config.ts
const PRACTICE = "e2e-practice-token";
const USER = "UHOMECAPT01";
const USER2 = "UHOMECAPT02";
let slack: FakeSlackClient;

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A Slack-signed app_home_opened event, as the E2E run sends it. */
async function homeOpened(userId: string, headers: Record<string, string> = {}): Promise<Response> {
  const body = JSON.stringify({
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
    event: { type: "app_home_opened", user: userId, tab: "home" },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  return SELF.fetch("https://x/slack/events", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": `v0=${await hmacHex(SIGNING, `v0:${ts}:${body}`)}`,
      ...headers,
    },
    body,
  });
}

async function capture(userId: string): Promise<Response> {
  return SELF.fetch(`https://x/api/practice/home/${userId}`, { headers: { authorization: `Bearer ${PRACTICE}` } });
}

async function waitForCapture(userId: string, drillsOnly: boolean): Promise<{ blocks: unknown[]; drills_only: boolean }> {
  for (let i = 0; i < 50; i++) {
    const res = await capture(userId);
    if (res.ok) {
      const body = (await res.json()) as { blocks: unknown[]; drills_only: boolean };
      if (body.drills_only === drillsOnly) return body;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no ${drillsOnly ? "drills-only" : "normal"} Home capture for ${userId}`);
}

beforeEach(() => {
  slack = new FakeSlackClient();
  __setStakeholderSlackClient(() => slack);
});
afterEach(() => __setStakeholderSlackClient(undefined));
afterAll(async () => {
  await env.DB.prepare("DELETE FROM home_view_captures WHERE slack_user_id IN (?, ?)").bind(USER, USER2).run();
});

describe("App Home E2E hooks (#552)", () => {
  it("the drills-only override needs the test env, the header and the practice token", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    const on = { "x-practice-drills-only": "1", "x-practice-token": PRACTICE };
    expect(withPracticeOverrides(E, h(on)).DRILLS_ONLY).toBe("true");
    expect(withPracticeOverrides(E, h({})).DRILLS_ONLY).toBeUndefined();
    expect(withPracticeOverrides(E, h({ "x-practice-drills-only": "1" })).DRILLS_ONLY).toBeUndefined();
    expect(withPracticeOverrides(E, h({ ...on, "x-practice-token": "wrong" })).DRILLS_ONLY).toBeUndefined();
    expect(withPracticeOverrides({ ...E, DEPLOYMENT_ENV: "production" } as Env, h(on)).DRILLS_ONLY).toBeUndefined();
    expect(withPracticeOverrides({ ...E, PRACTICE_API_TOKEN: "" } as Env, h(on)).DRILLS_ONLY).toBeUndefined();
  });

  it("publishing a Home view records it on the test env only", async () => {
    await publishHomeView(E, USER);
    expect(slack.publishedViews.at(-1)?.userId).toBe(USER);
    const res = await capture(USER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { blocks: unknown[]; drills_only: boolean };
    expect(body.drills_only).toBe(false);
    expect(body.blocks).toEqual(slack.publishedViews.at(-1)?.blocks);
    // Production never writes a capture.
    await publishHomeView({ ...E, DEPLOYMENT_ENV: "production" } as Env, USER2);
    expect((await capture(USER2)).status).toBe(404);
  });

  it("the capture endpoint is behind the practice gate", async () => {
    expect((await SELF.fetch(`https://x/api/practice/home/${USER}`)).status).toBe(401);
  });

  it("a signed app_home_opened publishes the normal Home tab, or the drills-only one with the override", async () => {
    expect((await homeOpened(USER)).status).toBe(200);
    const normal = JSON.stringify((await waitForCapture(USER, false)).blocks);
    expect(normal).toContain("Declare incident");
    expect(normal).toContain("Recent incidents");
    expect(normal).toContain("stakeholder");
    expect(normal).not.toContain("Drill mode");

    expect((await homeOpened(USER, { "x-practice-drills-only": "1", "x-practice-token": PRACTICE })).status).toBe(200);
    const drills = JSON.stringify((await waitForCapture(USER, true)).blocks);
    expect(drills).toContain("Drill mode");
    expect(drills).toContain("Start a drill");
    expect(drills).toContain("Recent drills");
    expect(drills).not.toContain("stakeholder");

    // A wrong token is just a normal request.
    await homeOpened(USER, { "x-practice-drills-only": "1", "x-practice-token": "nope" });
    expect((await waitForCapture(USER, false)).drills_only).toBe(false);
  });
});
