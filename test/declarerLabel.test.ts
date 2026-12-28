import { describe, it, expect } from "vitest";
import { declarerLabel } from "../src/postmortem/service";

describe("declarerLabel for agents (#703)", () => {
  it("shows a plain agent name", () => {
    expect(declarerLabel("mcp:datadog-helper")).toBe("datadog-helper (agent)");
  });
  it("flattens a user mention in an agent name so it can't read as a person", () => {
    expect(declarerLabel("mcp:<@U0ABC123>")).toBe("@U0ABC123 (agent)");
  });
  it("folds line breaks in an agent name to a space", () => {
    expect(declarerLabel("mcp:line one\nline two")).toBe("line one line two (agent)");
    expect(declarerLabel("mcp:a\r\n\r\nb")).toBe("a b (agent)");
  });
  it("still names people as mentions", () => {
    expect(declarerLabel("slack:U0ABC123")).toBe("<@U0ABC123>");
  });
});
