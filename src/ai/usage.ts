/// <reference types="@cloudflare/workers-types" />
// Model (OpenAI) call counter (#98, #176). Web Ask and the Slack bot record
// each model call per UTC day in D1 (`ai_usage`) for reporting only. There is
// NO cap: nothing is blocked or falls back because of the count. Spend is
// controlled by the budget set on the OpenAI API key.

import type { Env } from "../env";

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

/**
 * Count one model call for today. Best effort: a D1 error is logged and
 * swallowed so counting can never stop a model call.
 */
export async function recordAiCall(env: Env, now = new Date()): Promise<void> {
  try {
    await env.DB.prepare("INSERT INTO ai_usage (day, calls) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET calls = calls + 1")
      .bind(utcDay(now))
      .run();
  } catch (e) {
    console.error("ai usage count failed", e instanceof Error ? e.message : e);
  }
}

/** Model calls counted so far today. */
export async function aiCallsToday(env: Env, now = new Date()): Promise<number> {
  const row = await env.DB.prepare("SELECT calls FROM ai_usage WHERE day = ?").bind(utcDay(now)).first<{ calls: number }>();
  return row?.calls ?? 0;
}
