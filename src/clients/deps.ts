/// <reference types="@cloudflare/workers-types" />
// The one place that decides whether outbound integrations are real or faked,
// and the one place a Slack Web API client is built.
//
// Before this, ~15 modules each built their own Slack client and each read
// `AUTH_MODE === "bypass"` to decide on a fake, so the auth switch quietly
// doubled as "turn off Slack and OpenAI". Now:
//  - `integrationsFaked(env)` decides, from FAKE_INTEGRATIONS (falling back to
//    AUTH_MODE=bypass, which local dev and the test runner already set). It is
//    never true in production.
//  - `slackClient(env, scope)` builds the client. Tests can still swap in a
//    fake per module: each module's `__set…SlackClient` hook is a one-line
//    alias for `setSlackOverride(scope, f)`, so the overrides live here too.
// test/architecture.test.ts keeps it that way.

import type { Env } from "../env";
import type { SlackClient } from "./slack";
import { WebApiSlackClient } from "./slack";
import { FakeSlackClient } from "./fakeSlack";

type EnvLike = Pick<Env, "AUTH_MODE" | "FAKE_INTEGRATIONS" | "DEPLOYMENT_ENV">;

/**
 * True when Slack, OpenAI and the other outbound integrations should be
 * in-process fakes (local no-Slack dev, the test runner).
 *
 * FAKE_INTEGRATIONS=1/true or 0/false decides explicitly. Unset, it follows
 * AUTH_MODE=bypass, the switch local dev already uses. A production
 * deployment never fakes, whatever is set.
 */
export function integrationsFaked(env: EnvLike): boolean {
  if (env.DEPLOYMENT_ENV === "production") return false;
  const v = env.FAKE_INTEGRATIONS?.toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return env.AUTH_MODE === "bypass";
}

/** Faked integrations, or no OpenAI key: the AI helpers fall back to their canned fakes. */
export function aiFaked(env: EnvLike & Pick<Env, "OPENAI_API_KEY">): boolean {
  return integrationsFaked(env) || !env.OPENAI_API_KEY;
}

type SlackFactory = (env: Env) => SlackClient;
const slackOverrides = new Map<string, SlackFactory>();

/** Test hook: the Slack client one module (`scope`) uses. undefined clears it. */
export function setSlackOverride(scope: string, f: SlackFactory | undefined): void {
  if (f) slackOverrides.set(scope, f);
  else slackOverrides.delete(scope);
}

/** The Slack client for one module: its test override, else a fake or the real Web API client. */
export function slackClient(env: Env, scope: string): SlackClient {
  const override = slackOverrides.get(scope);
  if (override) return override(env);
  if (integrationsFaked(env)) return new FakeSlackClient(true);
  return new WebApiSlackClient(env.SLACK_BOT_TOKEN);
}

