// One place that builds integration clients (Slack, OpenAI-backed helpers) and
// decides real vs fake. See docs/ARCHITECTURE.md §10 (FAKE_INTEGRATIONS).
//
// Every module used to repeat "test override → fake if AUTH_MODE=bypass → real
// client". They now call into this registry instead; each module's test hook
// (`__set…SlackClient`, `__setIntentClassifier`, …) is a one-line alias for
// `setClientOverride(<key>, f)`, so tests keep injecting per module.
import type { Env } from "../env";
import type { SlackClient } from "./slack";
import { WebApiSlackClient } from "./slack";
import { FakeSlackClient } from "./fakeSlack";

/**
 * Whether integrations (Slack Web API, OpenAI) are replaced by in-process fakes.
 *
 * - `FAKE_INTEGRATIONS` unset (or any other value): follows `AUTH_MODE=bypass`,
 *   exactly as before this switch existed.
 * - `FAKE_INTEGRATIONS=1|true` / `0|false`: forces fakes on / off, independent
 *   of sign-in, so `AUTH_MODE` is only about sign-in.
 * - Ignored when `DEPLOYMENT_ENV=production`: production follows `AUTH_MODE`
 *   alone, so this var can never switch production to fakes.
 */
export function useFakeIntegrations(env: Env): boolean {
  if (env.DEPLOYMENT_ENV !== "production") {
    const v = (env.FAKE_INTEGRATIONS ?? "").trim().toLowerCase();
    if (v === "1" || v === "true") return true;
    if (v === "0" || v === "false") return false;
  }
  return env.AUTH_MODE === "bypass";
}

export type ClientFactory<T> = (env: Env) => T;

const overrides = new Map<string, ClientFactory<unknown>>();

/** Test hook: inject (or clear, with `undefined`) the client for one module key. */
export function setClientOverride<T>(key: string, f: ClientFactory<T> | undefined): void {
  if (f) overrides.set(key, f);
  else overrides.delete(key);
}

/** Override for `key` if a test set one, else the fake or the real client. */
export function buildClient<T>(
  key: string,
  env: Env,
  make: { fake: () => T; real: () => T },
): T {
  const override = overrides.get(key) as ClientFactory<T> | undefined;
  if (override) return override(env);
  return useFakeIntegrations(env) ? make.fake() : make.real();
}

/** The Slack client for one module: test override → fake → Web API. */
export function slackClientFor(key: string, env: Env): SlackClient {
  return buildClient<SlackClient>(key, env, {
    fake: () => new FakeSlackClient(true),
    real: () => new WebApiSlackClient(env.SLACK_BOT_TOKEN),
  });
}
