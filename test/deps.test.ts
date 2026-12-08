// Whether outbound integrations are faked is decided once (src/clients/deps.ts).
import { describe, expect, it } from "vitest";
import { integrationsFaked, aiFaked, setSlackOverride, slackClient } from "../src/clients/deps";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { WebApiSlackClient } from "../src/clients/slack";

describe("integration fakes", () => {
  it("FAKE_INTEGRATIONS decides; unset follows AUTH_MODE=bypass", () => {
    expect(integrationsFaked({ FAKE_INTEGRATIONS: "1" })).toBe(true);
    expect(integrationsFaked({ FAKE_INTEGRATIONS: "true" })).toBe(true);
    expect(integrationsFaked({ FAKE_INTEGRATIONS: "0", AUTH_MODE: "bypass" })).toBe(false);
    expect(integrationsFaked({ AUTH_MODE: "bypass" })).toBe(true);
    expect(integrationsFaked({})).toBe(false);
  });

  it("never fakes in production, whatever is set", () => {
    expect(integrationsFaked({ DEPLOYMENT_ENV: "production", FAKE_INTEGRATIONS: "1", AUTH_MODE: "bypass" })).toBe(false);
  });

  it("AI falls back to fakes with no OpenAI key", () => {
    expect(aiFaked({ OPENAI_API_KEY: "" })).toBe(true);
    expect(aiFaked({ OPENAI_API_KEY: "sk-x" })).toBe(false);
  });

  it("slackClient: per-module override, else fake or real", () => {
    const env = { SLACK_BOT_TOKEN: "xoxb", FAKE_INTEGRATIONS: "0" } as any;
    expect(slackClient(env, "t")).toBeInstanceOf(WebApiSlackClient);
    expect(slackClient({ ...env, FAKE_INTEGRATIONS: "1" }, "t")).toBeInstanceOf(FakeSlackClient);
    const mine = new FakeSlackClient(false);
    setSlackOverride("t", () => mine);
    expect(slackClient(env, "t")).toBe(mine);
    expect(slackClient(env, "other")).toBeInstanceOf(WebApiSlackClient);
    setSlackOverride("t", undefined);
    expect(slackClient(env, "t")).toBeInstanceOf(WebApiSlackClient);
  });
});
