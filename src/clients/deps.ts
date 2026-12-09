/// <reference types="@cloudflare/workers-types" />
// The one place outbound clients are built, and the one place that decides
// whether they are real or faked.
//
// Production code asks `deps(env).slack`, `deps(env).summarizer`,
// `deps(env).twilio`, … and never constructs a client itself. Tests swap any of
// them with one hook, `__setDeps({ slack: () => fake })`, and clear them with
// `__resetDeps()`. There are no per-module `__set…Client` hooks any more.
//
// Whether integrations are faked is `FAKE_INTEGRATIONS`, nothing else: it is
// not tied to `AUTH_MODE` (sign-in only) and is ignored in production.
// test/architecture.test.ts keeps it that way. See docs/ARCHITECTURE.md §10.

import type { Env } from "../env";
import type { SlackClient } from "./slack";
import { WebApiSlackClient } from "./slack";
import { FakeSlackClient } from "./fakeSlack";
import type { Summarizer } from "./openai";
import { OpenAiSummarizer } from "./openai";
import { FakeSummarizer } from "./fakeOpenai";
import type { TwilioClient } from "./twilio";
import { RestTwilioClient } from "./twilio";
import type { IssueTracker } from "./jira";
import { buildIssueTracker } from "./jira";
import type { StatusSink } from "../status/sink";
import { buildStatusSink } from "../status";
import { D1Db } from "../status/d1";
import { smartModel, fastModel } from "../ai/models";
import { recordAiCall } from "../ai/usage";
import { WebApiUsergroupClient, type UsergroupClient } from "../teams/service";
import { FakeIntentClassifier, OpenAiIntentClassifier, type IntentClassifier } from "../incidents/intent";
import { FakeIncidentAnswerer, OpenAiIncidentAnswerer, type IncidentAnswerer } from "../incidents/answerer";
import { FakeCatchUpWriter, OpenAiCatchUpWriter, type CatchUpWriter } from "../incidents/catchUp";
import { FakeAskModel, OpenAiAskModel, type AskModel } from "../ask/service";

type EnvLike = Pick<Env, "FAKE_INTEGRATIONS" | "DEPLOYMENT_ENV">;

/**
 * True when Slack and OpenAI should be in-process fakes (local no-Slack dev).
 * Only `FAKE_INTEGRATIONS=1` (or `true`) turns it on. A production deployment
 * never fakes, whatever is set.
 */
export function integrationsFaked(env: EnvLike): boolean {
  if (env.DEPLOYMENT_ENV === "production") return false;
  const v = env.FAKE_INTEGRATIONS?.trim().toLowerCase();
  return v === "1" || v === "true";
}

/** Faked integrations, or no OpenAI key: the AI helpers fall back to their canned fakes. */
export function aiFaked(env: EnvLike & Pick<Env, "OPENAI_API_KEY">): boolean {
  return integrationsFaked(env) || !env.OPENAI_API_KEY;
}

/** Every outbound client the app uses. */
export interface Deps {
  /** Slack Web API (bot token). */
  slack: SlackClient;
  /** OpenAI writer for progress updates and post-mortem drafts. */
  summarizer: Summarizer;
  /** Where the incident DO writes status (the internal D1 sink). */
  statusSink: StatusSink;
  /** On-call SMS/voice; null when Twilio is not configured. */
  twilio: TwilioClient | null;
  /** Jira; null when Jira is not configured. */
  issueTracker: IssueTracker | null;
  /** Slack usergroups (linked response teams). */
  usergroups: UsergroupClient;
  /** OpenAI: what an @mention in an incident channel asks for. */
  intentClassifier: IntentClassifier;
  /** OpenAI: in-channel answers about the incident. */
  incidentAnswerer: IncidentAnswerer;
  /** OpenAI: the "catch me up" summary. */
  catchUpWriter: CatchUpWriter;
  /** OpenAI: web Ask; null when there is no key. */
  askModel: AskModel | null;
}

export type DepFactories = { [K in keyof Deps]: (env: Env) => Deps[K] };

const defaults: DepFactories = {
  slack: (env) => (integrationsFaked(env) ? new FakeSlackClient(true) : new WebApiSlackClient(env.SLACK_BOT_TOKEN)),
  summarizer: (env) => (integrationsFaked(env) ? new FakeSummarizer() : new OpenAiSummarizer(env.OPENAI_API_KEY, smartModel(env))),
  statusSink: (env) => buildStatusSink(new D1Db(env.DB), env),
  // Twilio and Jira are config-gated, not faked: unset credentials mean "off".
  twilio: (env) =>
    env.ONCALL_TWILIO_ACCOUNT_SID && env.ONCALL_TWILIO_AUTH_TOKEN && env.ONCALL_TWILIO_FROM
      ? new RestTwilioClient(env.ONCALL_TWILIO_ACCOUNT_SID, env.ONCALL_TWILIO_AUTH_TOKEN)
      : null,
  issueTracker: (env) => buildIssueTracker(env),
  usergroups: (env) => new WebApiUsergroupClient(env.SLACK_BOT_TOKEN),
  intentClassifier: (env) =>
    aiFaked(env)
      ? new FakeIntentClassifier()
      : new OpenAiIntentClassifier(env.OPENAI_API_KEY, fastModel(env), () => recordAiCall(env)),
  incidentAnswerer: (env) =>
    aiFaked(env)
      ? new FakeIncidentAnswerer()
      : new OpenAiIncidentAnswerer(env.OPENAI_API_KEY, fastModel(env), () => recordAiCall(env)),
  catchUpWriter: (env) =>
    aiFaked(env) ? new FakeCatchUpWriter() : new OpenAiCatchUpWriter(env.OPENAI_API_KEY, fastModel(env), () => recordAiCall(env)),
  askModel: (env) => {
    if (integrationsFaked(env)) return new FakeAskModel();
    if (!env.OPENAI_API_KEY) return null;
    return new OpenAiAskModel(env.OPENAI_API_KEY, fastModel(env));
  },
};

let overrides: Partial<DepFactories> = {};

/**
 * The clients for one request, alarm or cron tick. Each is built on first use
 * (a test override wins, else the real or faked default) and kept for the
 * life of this object.
 */
export function deps(env: Env): Deps {
  return lazyDeps(env, (k) => overrides[k] ?? defaults[k]);
}

// Local no-Slack dev: the incident DO keeps its faked Slack and summarizer for
// the life of the isolate, so a fake channel's history survives across the
// DO's requests. Other callers get a fresh fake each time.
let devSlack: FakeSlackClient | undefined;
let devSummarizer: FakeSummarizer | undefined;
const incidentDefaults: Partial<DepFactories> = {
  slack: (env) => (integrationsFaked(env) ? (devSlack ??= new FakeSlackClient(true)) : defaults.slack(env)),
  summarizer: (env) => (integrationsFaked(env) ? (devSummarizer ??= new FakeSummarizer(true)) : defaults.summarizer(env)),
};

/** The incident DO's clients: deps(), except that faked ones persist across its requests. */
export function incidentDeps(env: Env): Deps {
  return lazyDeps(env, (k) => overrides[k] ?? incidentDefaults[k] ?? defaults[k]);
}

function lazyDeps(env: Env, pick: <K extends keyof Deps>(k: K) => DepFactories[K]): Deps {
  const built: Partial<Deps> = {};
  const out = {} as Deps;
  for (const k of Object.keys(defaults) as (keyof Deps)[]) {
    Object.defineProperty(out, k, {
      enumerable: true,
      get() {
        if (!(k in built)) (built as Record<string, unknown>)[k] = pick(k)(env);
        return built[k];
      },
    });
  }
  return out;
}

/**
 * Test hook: replace some clients. Keys not named keep their current override;
 * a key given as `undefined` goes back to the default.
 */
export function __setDeps(o: Partial<DepFactories>): void {
  for (const k of Object.keys(o) as (keyof Deps)[]) {
    const f = o[k];
    if (f) (overrides as Record<string, unknown>)[k] = f;
    else delete overrides[k];
  }
}

/** Test hook: every client back to its default. */
export function __resetDeps(): void {
  overrides = {};
}
