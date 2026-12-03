import { describe, expect, it } from "vitest";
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
