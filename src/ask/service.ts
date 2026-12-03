/// <reference types="@cloudflare/workers-types" />
// Cmd+K tier 3: "Ask" (#98). A natural-language question answered by a model
// that may call the MCP READ tools (reports, insights, incidents, timelines),
// with an answer grounded in, and citing, the data those calls returned.
//
// Spend is bounded: each question takes one call from the shared daily model
// budget (src/ai/budget.ts, AI_DAILY_CAP per UTC day, shared with the Slack
// bot, #176). Over the cap we reply "daily limit reached" without calling the
// model.
//
// Read-only by construction: only the tools in ASK_TOOLS are offered to the
// model or callable from here. raise_incident and any future write tools are
// never reachable through Ask.

import type { Env } from "../env";
import { recordAudit } from "../audit/log";
import { AI_DAILY_CAP, takeAiCall } from "../ai/budget";
import { MCP_TOOLS } from "../mcp/server";

export const ASK_DAILY_CAP = AI_DAILY_CAP;
const MAX_ROUNDS = 4; // model turns per question (tool calls in between)
const MAX_QUESTION = 500;
const MAX_TOOL_OUTPUT = 12_000; // chars of JSON fed back per tool call
const OPENAI_API = "https://api.openai.com/v1/chat/completions";

/** The MCP tools Ask may use. Read-only. */
export const ASK_TOOLS = [
  "get_report",
  "get_insights",
  "list_follow_ups",
  "list_incidents",
  "get_incident",
  "get_incident_timeline",
  "get_draft_report_data",
] as const;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** The model port: one chat turn, possibly asking for tool calls. */
export interface AskModel {
  chat(messages: ChatMessage[], tools: ToolSpec[]): Promise<{ content: string | null; tool_calls?: ToolCall[] }>;
}

export class OpenAiAskModel implements AskModel {
  private readonly model: string;
  constructor(
    private readonly apiKey: string,
    model?: string,
  ) {
    this.model = model?.trim() ? model.trim() : "gpt-4o-mini";
  }
  async chat(messages: ChatMessage[], tools: ToolSpec[]) {
    const res = await fetch(OPENAI_API, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      // Reasoning models (gpt-5.x, o-series) refuse function tools on chat
      // completions unless reasoning is off; older models reject the field.
      body: JSON.stringify({
        model: this.model,
        ...(/^(gpt-5|o\d)/.test(this.model) ? { reasoning_effort: "none" } : {}),
        messages,
        tools,
      }),
    });
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
      error?: { message?: string };
    };
    if (data.error) throw new Error(`openai failed: ${data.error.message}`);
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error("openai returned no message");
    return { content: msg.content ?? null, tool_calls: msg.tool_calls };
  }
}

/** Dev/bypass model: no network, answers from one list_incidents call. */
export class FakeAskModel implements AskModel {
  async chat(messages: ChatMessage[]) {
    const last = messages[messages.length - 1];
    if (last.role === "user") {
      return {
        content: null,
        tool_calls: [{ id: "call_1", type: "function" as const, function: { name: "list_incidents", arguments: '{"limit":5}' } }],
      };
    }
    const n = (() => {
      try {
        return (JSON.parse(last.content ?? "{}").incidents ?? []).length;
      } catch {
        return 0;
      }
    })();
    return { content: `(dev) Looked at the ${n} most recent incidents.` };
  }
}

let modelOverride: ((env: Env) => AskModel) | undefined;
export function __setAskModel(f: ((env: Env) => AskModel) | undefined): void {
  modelOverride = f;
}
function buildModel(env: Env): AskModel | null {
  if (modelOverride) return modelOverride(env);
  if (env.AUTH_MODE === "bypass") return new FakeAskModel();
  if (!env.OPENAI_API_KEY) return null;
  return new OpenAiAskModel(env.OPENAI_API_KEY, env.OPENAI_MODEL);
}

export interface Citation {
  tool: string;
  args: Record<string, unknown>;
  /** Incident ids this call was about or returned (for links). */
  incident_ids: string[];
}

export type AskResult =
  | { ok: true; answer: string; citations: Citation[]; remaining: number }
  | { ok: false; error: "empty_question" | "question_too_long" | "not_configured" | "daily_limit_reached" | "model_failed"; message: string };

function utcDayRange(now: Date): [string, string] {
  const start = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  return [start.toISOString(), new Date(start.getTime() + 86_400_000).toISOString()];
}

/** Questions asked so far today (UTC), across the whole deployment. */
export async function askCallsToday(env: Env, now = new Date()): Promise<number> {
  const [from, to] = utcDayRange(now);
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ask.query' AND at >= ? AND at < ?")
    .bind(from, to)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const systemPrompt = (now: Date) =>
  "You answer questions about this company's incidents for an internal incident-management tool. " +
  "Use the provided tools to look up data; never guess numbers, dates, or incident details. " +
  "If the tools don't hold the answer, say so plainly. Answer in a few short sentences or a short list, " +
  "in plain text (no markdown headings). Refer to incidents by id (e.g. INC-42) so they can be linked. " +
  `Today is ${now.toISOString().slice(0, 10)}.`;

function incidentIdsIn(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || out.size >= 20) return;
  if (typeof value === "string") {
    if (/^INC-\d+$/.test(value)) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) incidentIdsIn(v, out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if ((k === "id" || k === "incident_id") && typeof v === "string") incidentIdsIn(v, out, depth);
      else if (typeof v === "object") incidentIdsIn(v, out, depth + 1);
    }
  }
}

/** Answer one question. `cap` is overridable for tests only. */
export async function askQuestion(
  env: Env,
  rawQuestion: string,
  actor: string,
  opts: { cap?: number; now?: Date } = {},
): Promise<AskResult> {
  const question = rawQuestion.trim();
  if (!question) return { ok: false, error: "empty_question", message: "Ask a question first." };
  if (question.length > MAX_QUESTION) {
    return { ok: false, error: "question_too_long", message: `Keep questions under ${MAX_QUESTION} characters.` };
  }
  const model = buildModel(env);
  if (!model) return { ok: false, error: "not_configured", message: "Ask isn't configured on this deployment (no OpenAI key)." };

  const cap = opts.cap ?? ASK_DAILY_CAP;
  const used = await takeAiCall(env, { cap, now: opts.now });
  if (used === null) {
    return { ok: false, error: "daily_limit_reached", message: `Daily limit reached: Ask answers ${cap} questions a day. Try again tomorrow (UTC).` };
  }
  // Count the question before calling the model, so a failure still counts.
  await recordAudit(env, { actor, action: "ask.query", source: "web", detail: { question: question.slice(0, 200) } });

  const tools = MCP_TOOLS.filter((t) => (ASK_TOOLS as readonly string[]).includes(t.name));
  const specs: ToolSpec[] = tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt(opts.now ?? new Date()) },
    { role: "user", content: question },
  ];
  const citations: Citation[] = [];

  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const lastRound = round === MAX_ROUNDS - 1;
      const reply = await model.chat(messages, lastRound ? [] : specs);
      if (!reply.tool_calls?.length || lastRound) {
        const answer = reply.content?.trim() || "I couldn't find an answer in the incident data.";
        return { ok: true, answer, citations, remaining: Math.max(0, cap - used) };
      }
      messages.push({ role: "assistant", content: reply.content, tool_calls: reply.tool_calls });
      for (const call of reply.tool_calls) {
        const tool = tools.find((t) => t.name === call.function.name);
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || "{}");
        } catch {
          /* bad args: the tool sees {} */
        }
        let output: string;
        if (!tool) {
          output = `error: tool ${call.function.name} is not available`;
        } else {
          try {
            const data = await tool.handler(env, args, "ask");
            const ids = new Set<string>();
            incidentIdsIn(args, ids);
            incidentIdsIn(data, ids);
            citations.push({ tool: tool.name, args, incident_ids: [...ids] });
            output = JSON.stringify(data);
            if (output.length > MAX_TOOL_OUTPUT) output = `${output.slice(0, MAX_TOOL_OUTPUT)}…(truncated)`;
          } catch (e) {
            output = `error: ${(e as Error).message}`;
          }
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: output });
      }
    }
  } catch (e) {
    return { ok: false, error: "model_failed", message: `Ask failed: ${(e as Error).message}` };
  }
  return { ok: false, error: "model_failed", message: "Ask didn't reach an answer." };
}
