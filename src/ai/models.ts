// Which OpenAI model each job uses. Two non-secret vars (wrangler.jsonc):
//   OPENAI_MODEL_FAST  - cheap, quick calls: Slack intent classifier, in-channel
//                        answers, web Ask (function calling).
//   OPENAI_MODEL_SMART - heavier writing: auto-summaries, post-mortem drafts.
// Each falls back to the legacy OPENAI_MODEL, then gpt-4o-mini.
//
// Web Ask stays on FAST because it needs function tools on Chat Completions,
// which gpt-6.2-sol only allows with reasoning off, and gpt-6.2-sol refuses
// reasoning_effort "none" (checked against the API 2026-12-03).

import type { Env } from "../env";

const DEFAULT_MODEL = "gpt-4o-mini";
const pick = (...vals: (string | undefined)[]) => vals.map((v) => v?.trim()).find((v) => v) ?? DEFAULT_MODEL;

export const fastModel = (env: Env): string => pick(env.OPENAI_MODEL_FAST, env.OPENAI_MODEL);
export const smartModel = (env: Env): string => pick(env.OPENAI_MODEL_SMART, env.OPENAI_MODEL);

/**
 * `{ reasoning_effort: "none" }` for models that accept it (gpt-5.x, o-series,
 * gpt-6 Luna), else nothing. Older models reject the field, and gpt-6.x Sol /
 * Astra reject "none".
 */
export function noReasoning(model: string): { reasoning_effort?: "none" } {
  return /^(gpt-5|o\d|gpt-6(\.\d+)?-luna)/.test(model) ? { reasoning_effort: "none" } : {};
}
