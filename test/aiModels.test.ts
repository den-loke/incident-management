import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPostmortemSummarizer } from "../src/postmortem/service";
import { buildIntentClassifier } from "../src/incidents/intent";
import { fastModel, noReasoning, smartModel } from "../src/ai/models";

describe("model selection", () => {
  it("uses the fast and smart vars", () => {
    const env = { OPENAI_MODEL_FAST: "gpt-6-luna", OPENAI_MODEL_SMART: "gpt-6.2-sol", OPENAI_MODEL: "gpt-5.6-terra" } as any;
    expect(fastModel(env)).toBe("gpt-6-luna");
    expect(smartModel(env)).toBe("gpt-6.2-sol");
  });

  it("falls back to OPENAI_MODEL, then gpt-4o-mini, ignoring blanks", () => {
    expect(fastModel({ OPENAI_MODEL_FAST: "  ", OPENAI_MODEL: "gpt-5.6-terra" } as any)).toBe("gpt-5.6-terra");
    expect(smartModel({} as any)).toBe("gpt-4o-mini");
  });

  it("turns reasoning off only where the model accepts none", () => {
    expect(noReasoning("gpt-6-luna")).toEqual({ reasoning_effort: "none" });
    expect(noReasoning("gpt-5.6-terra")).toEqual({ reasoning_effort: "none" });
    expect(noReasoning("gpt-6.2-sol")).toEqual({});
    expect(noReasoning("gpt-4o-mini")).toEqual({});
  });
});

describe("model wiring at call sites", () => {
  afterEach(() => vi.unstubAllGlobals());
  const env = { OPENAI_API_KEY: "sk-test", OPENAI_MODEL_FAST: "fast-model", OPENAI_MODEL_SMART: "smart-model" } as any;
  function captureModel(content: string) {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push((JSON.parse(String(init.body)) as { model: string }).model);
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { headers: { "content-type": "application/json" } });
    });
    return sent;
  }

  it("post-mortem drafts use OPENAI_MODEL_SMART", async () => {
    const sent = captureModel("{}");
    await buildPostmortemSummarizer(env).draftPostmortem("I", []);
    expect(sent).toEqual(["smart-model"]);
  });

  it("the Slack intent classifier uses OPENAI_MODEL_FAST", async () => {
    const sent = captureModel(JSON.stringify({ action: "unknown" }));
    await buildIntentClassifier({ ...env, DB: { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) } }).classify("<@UBOT> hi");
    expect(sent).toEqual(["fast-model"]);
  });
});
