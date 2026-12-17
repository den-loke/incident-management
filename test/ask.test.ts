// Cmd+K tier 3 "Ask" (#98): read-only tool use, citations, and usage counting (no cap).
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aiCallsToday } from "../src/ai/usage";
import { __setAskModel, ASK_TOOLS, askQuestion, type AskModel, type ChatMessage, type ToolSpec } from "../src/ask/service";

const INC = "INC-98001";
const ACTOR = "web:U_ASKTEST";
const DAY = new Date();

/** A scripted model: replies in order, recording what it was offered. */
function scripted(replies: Awaited<ReturnType<AskModel["chat"]>>[]) {
  const seen: { messages: ChatMessage[]; tools: ToolSpec[] }[] = [];
  const model: AskModel = {
    async chat(messages, tools) {
      seen.push({ messages: [...messages], tools });
      const r = replies.shift();
      if (!r) throw new Error("no scripted reply");
      return r;
    },
  };
  return { model, seen };
}

const call = (name: string, args: unknown, id = "c1") => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});

async function clean() {
  await env.DB.prepare("DELETE FROM ai_usage WHERE day = ?").bind(DAY.toISOString().slice(0, 10)).run();
  await env.DB.prepare("DELETE FROM audit_log WHERE action = 'ask.query' AND actor = ?").bind(ACTOR).run();
  await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id = ?").bind(INC).run();
  await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(INC).run();
}

describe("Ask", () => {
  beforeEach(async () => {
    await clean();
    await env.DB.prepare("INSERT INTO incidents (id, name, status, severity, created_at) VALUES (?, 'Ask test outage', 'resolved', 'sev1', '2001-02-01T00:00:00Z')")
      .bind(INC)
      .run();
  });
  afterEach(async () => {
    __setAskModel(undefined);
    await clean();
  });

  it("answers via read tools and cites the incidents it used", async () => {
    const { model, seen } = scripted([
      { content: null, tool_calls: [call("get_incident", { incident_id: INC })] },
      { content: `${INC} was a SEV1 and is resolved.` },
    ]);
    __setAskModel(() => model);
    const out = await askQuestion(env as any, "What happened in INC-98001?", ACTOR, { now: DAY });
    expect(out).toMatchObject({ ok: true, answer: `${INC} was a SEV1 and is resolved.` });
    if (!out.ok) throw new Error("expected an answer");
    expect(out.citations).toEqual([{ tool: "get_incident", args: { incident_id: INC }, incident_ids: [INC] }]);
    // The tool's JSON went back to the model.
    const toolMsg = seen[1].messages.find((m) => m.role === "tool")!;
    expect(JSON.parse(toolMsg.content!).name).toBe("Ask test outage");
  });

  it("offers only read-only tools, and refuses a write tool the model asks for", async () => {
    const { model, seen } = scripted([
      { content: null, tool_calls: [call("raise_incident", { name: "should never happen" })] },
      { content: "I can't do that." },
    ]);
    __setAskModel(() => model);
    await askQuestion(env as any, "Raise an incident for me", ACTOR, { now: DAY });
    expect(seen[0].tools.map((t) => t.function.name).sort()).toEqual([...ASK_TOOLS].sort());
    expect(seen[1].messages.find((m) => m.role === "tool")!.content).toContain("not available");
    const raised = await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents WHERE name = 'should never happen'").first<{ n: number }>();
    expect(raised?.n).toBe(0);
  });

  it("stops after a few rounds even if the model keeps calling tools", async () => {
    const loop = { content: "partial", tool_calls: [call("get_report", {})] };
    const { model, seen } = scripted([loop, loop, loop, { content: "final" }]);
    __setAskModel(() => model);
    const out = await askQuestion(env as any, "How are we doing this month?", ACTOR, { now: DAY });
    expect(out).toMatchObject({ ok: true, answer: "final" });
    expect(seen).toHaveLength(4);
    expect(await aiCallsToday(env as any, DAY)).toBe(4); // one per model turn
    expect(seen[3].tools).toEqual([]); // last round: answer only
  });

  it("has no daily cap: every question reaches the model and is counted", async () => {
    const replies = Array.from({ length: 5 }, (_, i) => ({ content: `answer ${i}` }));
    const { model, seen } = scripted(replies);
    __setAskModel(() => model);
    for (let i = 0; i < 5; i++) {
      expect(await askQuestion(env as any, `question ${i}`, ACTOR, { now: DAY })).toMatchObject({ ok: true });
    }
    expect(seen).toHaveLength(5);
    expect(await aiCallsToday(env as any, DAY)).toBe(5);
  });

  it("validates the question and reports a missing OpenAI key", async () => {
    expect(await askQuestion(env as any, "   ", ACTOR)).toMatchObject({ ok: false, error: "empty_question" });
    expect(await askQuestion(env as any, "x".repeat(501), ACTOR)).toMatchObject({ ok: false, error: "question_too_long" });
    const noKey = { ...env, AUTH_MODE: "slack", OPENAI_API_KEY: "" } as any;
    expect(await askQuestion(noKey, "anything", ACTOR)).toMatchObject({ ok: false, error: "not_configured" });
  });

  it("treats a question of only zero-width characters as empty and never calls the model (#497)", async () => {
    const { model, seen } = scripted([{ content: "should not be asked" }]);
    __setAskModel(() => model);
    expect(await askQuestion(env as any, "\u200b \ufeff\u200d", ACTOR, { now: DAY })).toMatchObject({ ok: false, error: "empty_question" });
    expect(await askQuestion(env as any, "\u2060\u200c\u180e", ACTOR, { now: DAY })).toMatchObject({ ok: false, error: "empty_question" });
    expect(seen).toHaveLength(0);
    expect(await aiCallsToday(env as any, DAY)).toBe(0);
  });

  it("the route needs a session", async () => {
    const res = await SELF.fetch("https://example.com/api/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "hi there" }),
    });
    expect(res.status).toBe(401);
  });
});
