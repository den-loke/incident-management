// Scenario plumbing: a context with the personas, a step recorder that builds a
// play-by-play timeline, and small assertion helpers.
import type { E2EConfig, Persona } from "./config.ts";
import { SlackActor, slackCall, waitFor, type SlackMessage } from "./slack.ts";
import { getIncident } from "./app.ts";

export interface StepRecord {
  name: string;
  ok: boolean;
  ms: number;
  detail?: string;
}

export interface ScenarioResult {
  id: string;
  title: string;
  ok: boolean;
  steps: StepRecord[];
  incidents: { id: string; channel: string | null }[];
  error?: string;
  /** Failed on the first attempt and passed on the retry (--retry). */
  flaky?: boolean;
  /** The first attempt's error when the scenario was retried (kept whether or not the retry passed). */
  first_error?: string;
}

export interface Ctx {
  cfg: E2EConfig;
  runId: string;
  actors: Record<Persona, SlackActor>;
  botUserId: string;
  teamId: string;
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  trackIncident(id: string, channel: string | null): void;
}

export interface Scenario {
  id: string;
  title: string;
  run(ctx: Ctx): Promise<void>;
}

export class AssertionError extends Error {}

export function check(cond: unknown, message: string): asserts cond {
  if (!cond) throw new AssertionError(message);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export { sleep, waitFor };

/** Bot messages in a channel since `oldest`, newest first. */
export async function botMessages(ctx: Ctx, channel: string, oldest?: string): Promise<SlackMessage[]> {
  const msgs = await ctx.actors.manager.history(channel, oldest, 100);
  return msgs.filter((m) => m.bot_id || m.user === ctx.botUserId);
}

/**
 * Bot answers to the message `ts`: threaded replies under it (answers are threaded)
 * plus any top-level bot message posted after it, so either shape is found.
 */
export async function botAnswers(ctx: Ctx, channel: string, ts: string): Promise<SlackMessage[]> {
  const isBot = (m: SlackMessage) => Boolean(m.bot_id) || m.user === ctx.botUserId;
  const [threaded, topLevel] = await Promise.all([ctx.actors.manager.replies(channel, ts), botMessages(ctx, channel, ts)]);
  return [...threaded.filter(isBot), ...topLevel];
}

/**
 * Declare a drill incident by a real Slack message ("@bot declare [E2E] …") in the
 * E2E channel, then find it from the pointer the bot posts back.
 */
export async function declareViaSlack(ctx: Ctx, title: string, by: Persona = "manager"): Promise<{ id: string; channel: string }> {
  const name = `[E2E] ${ctx.runId} ${title}`;
  // An explicit @-mention: a plain "declare …" only gets a confirm prompt (#200).
  const ts = await ctx.actors[by].post(ctx.cfg.channelId, mention(ctx, `declare ${name}`));
  const pointer = await waitFor("declare pointer in the E2E channel", async () => {
    const msgs = await botMessages(ctx, ctx.cfg.channelId, ts);
    return msgs.find((m) => (m.text ?? "").includes(ctx.runId) && /INC-\d+/.test(m.text ?? ""));
  }, 45_000);
  const id = (pointer.text ?? "").match(/INC-\d+/)![0];
  const channel = (pointer.text ?? "").match(/<#(C[A-Z0-9]+)/)?.[1];
  check(channel, `pointer for ${id} has no channel link: ${pointer.text}`);
  ctx.trackIncident(id, channel);
  const state = await getIncident(ctx.cfg, id);
  check(state.incident.is_drill === 1, `${id} should be tagged as a drill (is_drill=${state.incident.is_drill})`);
  return { id, channel };
}

/** "<@BOT> text" so Slack delivers an app_mention. */
export function mention(ctx: Ctx, text: string): string {
  return `<@${ctx.botUserId}> ${text}`;
}

export async function makeCtx(cfg: E2EConfig, runId: string, result: ScenarioResult): Promise<Ctx> {
  const actors = {
    manager: await new SlackActor("manager", cfg.personaTokens.manager).init(),
    engineer: await new SlackActor("engineer", cfg.personaTokens.engineer).init(),
    support: await new SlackActor("support", cfg.personaTokens.support).init(),
  };
  const bot = await slackCall<{ user_id: string; team_id: string }>(cfg.botToken, "auth.test", {});
  return {
    cfg,
    runId,
    actors,
    botUserId: bot.user_id,
    teamId: bot.team_id,
    trackIncident(id, channel) {
      if (!result.incidents.some((i) => i.id === id)) result.incidents.push({ id, channel });
    },
    async step(name, fn) {
      const t0 = Date.now();
      try {
        const out = await fn();
        result.steps.push({ name, ok: true, ms: Date.now() - t0 });
        return out;
      } catch (e) {
        result.steps.push({ name, ok: false, ms: Date.now() - t0, detail: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    },
  };
}
