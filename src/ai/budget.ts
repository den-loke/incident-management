/// <reference types="@cloudflare/workers-types" />
// Shared daily budget for model (OpenAI) calls (#98, #176). Web Ask and the
// Slack bot draw from one cap of AI_DAILY_CAP calls per UTC day across the
// deployment, counted in D1 (`ai_usage`). Callers take a call BEFORE hitting
// the model; when the budget is spent they skip the model and use their
// existing no-OpenAI fallback.

import type { Env } from "../env";

export const AI_DAILY_CAP = 200;

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

/**
 * Take one call from today's budget. Returns the calls used today including
 * this one, or null when the cap is already reached (nothing is counted then).
 */
export async function takeAiCall(env: Env, opts: { cap?: number; now?: Date } = {}): Promise<number | null> {
  const cap = opts.cap ?? AI_DAILY_CAP;
  if (cap <= 0) return null;
  const row = await env.DB.prepare(
    "INSERT INTO ai_usage (day, calls) VALUES (?, 1) " +
      "ON CONFLICT(day) DO UPDATE SET calls = calls + 1 WHERE calls < ? RETURNING calls",
  )
    .bind(utcDay(opts.now ?? new Date()), cap)
    .first<{ calls: number }>();
  return row?.calls ?? null;
}

/** Model calls counted so far today. */
export async function aiCallsToday(env: Env, now = new Date()): Promise<number> {
  const row = await env.DB.prepare("SELECT calls FROM ai_usage WHERE day = ?").bind(utcDay(now)).first<{ calls: number }>();
  return row?.calls ?? 0;
}

/**
 * True when a call was taken. Any D1 error counts as "no budget" so the
 * caller falls back rather than spending without a count.
 */
export async function aiBudgetAllows(env: Env): Promise<boolean> {
  try {
    return (await takeAiCall(env)) !== null;
  } catch (e) {
    console.error("ai budget check failed", e instanceof Error ? e.message : e);
    return false;
  }
}
