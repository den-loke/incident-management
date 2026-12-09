// Outbound clients are built, and fakes decided, in one place (src/clients/deps.ts).
import { afterEach, describe, expect, it } from "vitest";
import { integrationsFaked, aiFaked, deps, incidentDeps, __setDeps, __resetDeps } from "../src/clients/deps";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { WebApiSlackClient } from "../src/clients/slack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { OpenAiSummarizer } from "../src/clients/openai";
import { FakeIntentClassifier } from "../src/incidents/intent";
import type { Env } from "../src/env";

const real = { SLACK_BOT_TOKEN: "xoxb", OPENAI_API_KEY: "sk-x" } as Env;
const faked = { ...real, FAKE_INTEGRATIONS: "1" } as Env;

describe("integration fakes", () => {
  it("only FAKE_INTEGRATIONS turns fakes on", () => {
    expect(integrationsFaked({ FAKE_INTEGRATIONS: "1" })).toBe(true);
    expect(integrationsFaked({ FAKE_INTEGRATIONS: "true" })).toBe(true);
    expect(integrationsFaked({ FAKE_INTEGRATIONS: "0" })).toBe(false);
    expect(integrationsFaked({})).toBe(false);
  });

  it("AUTH_MODE=bypass is sign-in only: it does not fake integrations", () => {
    expect(integrationsFaked({ AUTH_MODE: "bypass" } as Env)).toBe(false);
    expect(deps({ ...real, AUTH_MODE: "bypass" } as Env).slack).toBeInstanceOf(WebApiSlackClient);
  });

  it("never fakes in production, whatever is set", () => {
    expect(integrationsFaked({ DEPLOYMENT_ENV: "production", FAKE_INTEGRATIONS: "1" })).toBe(false);
  });

  it("AI falls back to fakes with no OpenAI key", () => {
    expect(aiFaked({ OPENAI_API_KEY: "" })).toBe(true);
    expect(aiFaked({ OPENAI_API_KEY: "sk-x" })).toBe(false);
    expect(deps({ ...real, OPENAI_API_KEY: "" }).intentClassifier).toBeInstanceOf(FakeIntentClassifier);
    expect(deps({ ...real, OPENAI_API_KEY: "" }).askModel).toBeNull();
  });
});

describe("deps(env)", () => {
  afterEach(() => __resetDeps());

  it("builds real clients, or fakes when integrations are faked", () => {
    expect(deps(real).slack).toBeInstanceOf(WebApiSlackClient);
    expect(deps(real).summarizer).toBeInstanceOf(OpenAiSummarizer);
    expect(deps(faked).slack).toBeInstanceOf(FakeSlackClient);
    expect(deps(faked).summarizer).toBeInstanceOf(FakeSummarizer);
  });

  it("Twilio and Jira are off (null) until configured", () => {
    expect(deps(real).twilio).toBeNull();
    expect(deps(real).issueTracker).toBeNull();
  });

  it("one override reaches every caller; undefined or reset restores the default", () => {
    const mine = new FakeSlackClient(false);
    __setDeps({ slack: () => mine });
    expect(deps(real).slack).toBe(mine);
    expect(incidentDeps(real).slack).toBe(mine);
    __setDeps({ summarizer: () => new FakeSummarizer() });
    expect(deps(real).slack).toBe(mine); // other keys are kept
    __setDeps({ slack: undefined });
    expect(deps(real).slack).toBeInstanceOf(WebApiSlackClient);
    expect(deps(real).summarizer).toBeInstanceOf(FakeSummarizer);
    __resetDeps();
    expect(deps(real).summarizer).toBeInstanceOf(OpenAiSummarizer);
  });

  it("builds each client once per deps() object, and only when used", () => {
    let built = 0;
    __setDeps({ slack: () => (built++, new FakeSlackClient(false)) });
    const d = deps(real);
    expect(built).toBe(0);
    expect(d.slack).toBe(d.slack);
    expect(built).toBe(1);
  });

  it("the incident DO keeps one faked Slack and summarizer across requests; others get fresh fakes", () => {
    expect(incidentDeps(faked).slack).toBe(incidentDeps(faked).slack);
    expect(incidentDeps(faked).summarizer).toBe(incidentDeps(faked).summarizer);
    expect(deps(faked).slack).not.toBe(deps(faked).slack);
    expect(incidentDeps(real).slack).toBeInstanceOf(WebApiSlackClient);
  });
});
