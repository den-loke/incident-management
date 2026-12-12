// One place builds integration clients and decides real vs fake (#420).
import { afterEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { buildClient, setClientOverride, slackClientFor, useFakeIntegrations } from "../src/clients/deps";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { WebApiSlackClient } from "../src/clients/slack";

const env = (vars: Partial<Env>): Env => ({ SLACK_BOT_TOKEN: "xoxb-test", ...vars }) as unknown as Env;

describe("useFakeIntegrations", () => {
  it("follows AUTH_MODE=bypass when FAKE_INTEGRATIONS is unset (unchanged behaviour)", () => {
    expect(useFakeIntegrations(env({ AUTH_MODE: "bypass" }))).toBe(true);
    expect(useFakeIntegrations(env({}))).toBe(false);
    expect(useFakeIntegrations(env({ AUTH_MODE: "slack" }))).toBe(false);
    expect(useFakeIntegrations(env({ AUTH_MODE: "bypass", FAKE_INTEGRATIONS: "" }))).toBe(true);
    expect(useFakeIntegrations(env({ AUTH_MODE: "bypass", FAKE_INTEGRATIONS: "maybe" }))).toBe(true);
  });

  it("FAKE_INTEGRATIONS forces fakes on or off independent of sign-in", () => {
    expect(useFakeIntegrations(env({ FAKE_INTEGRATIONS: "1" }))).toBe(true);
    expect(useFakeIntegrations(env({ FAKE_INTEGRATIONS: "TRUE", DEPLOYMENT_ENV: "test" }))).toBe(true);
    expect(useFakeIntegrations(env({ AUTH_MODE: "bypass", FAKE_INTEGRATIONS: "0" }))).toBe(false);
    expect(useFakeIntegrations(env({ AUTH_MODE: "bypass", FAKE_INTEGRATIONS: "false" }))).toBe(false);
  });

  it("is ignored in production, which follows AUTH_MODE alone", () => {
    expect(useFakeIntegrations(env({ DEPLOYMENT_ENV: "production", FAKE_INTEGRATIONS: "1" }))).toBe(false);
    expect(
      useFakeIntegrations(env({ DEPLOYMENT_ENV: "production", AUTH_MODE: "bypass", FAKE_INTEGRATIONS: "0" })),
    ).toBe(true);
  });
});

describe("client registry", () => {
  afterEach(() => {
    setClientOverride("a", undefined);
    setClientOverride("b", undefined);
  });

  it("builds the fake or the real Slack client from the switch", () => {
    expect(slackClientFor("a", env({ AUTH_MODE: "bypass" }))).toBeInstanceOf(FakeSlackClient);
    expect(slackClientFor("a", env({}))).toBeInstanceOf(WebApiSlackClient);
    expect(slackClientFor("a", env({ AUTH_MODE: "bypass", FAKE_INTEGRATIONS: "0" }))).toBeInstanceOf(
      WebApiSlackClient,
    );
  });

  it("a test override wins, is per key, and clears with undefined", () => {
    const mine = new FakeSlackClient();
    setClientOverride("a", () => mine);
    expect(slackClientFor("a", env({}))).toBe(mine);
    expect(slackClientFor("b", env({}))).toBeInstanceOf(WebApiSlackClient);
    setClientOverride("a", undefined);
    expect(slackClientFor("a", env({}))).toBeInstanceOf(WebApiSlackClient);
  });

  it("buildClient picks fake or real for any client type", () => {
    const make = { fake: () => "fake", real: () => "real" };
    expect(buildClient("a", env({ FAKE_INTEGRATIONS: "1" }), make)).toBe("fake");
    expect(buildClient("a", env({}), make)).toBe("real");
  });
});
