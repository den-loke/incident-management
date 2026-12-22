// Model-written Markdown reads cleanly in Slack (#451).
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownToMrkdwn } from "../src/slack/escape";
import { OpenAiIncidentAnswerer, answerSystemPrompt, type IncidentContext } from "../src/incidents/answerer";
import { OpenAiCatchUpWriter } from "../src/incidents/catchUp";

const okJson = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { headers: { "content-type": "application/json" } });

const ctx = {
  incidentId: "INC-1", name: "Checkout down", status: "investigating", severity: "SEV1", routingPath: "slack",
  createdAt: "2031-05-05T09:00:00Z", resolvedAt: null, roles: [], onCall: null,
  durations: { total_seconds: null, time_to_identify_seconds: null, time_to_resolve_seconds: null }, timeline: [],
} as unknown as IncidentContext;

describe("markdownToMrkdwn", () => {
  it("turns **bold** and __bold__ into Slack bold", () => {
    expect(markdownToMrkdwn("INC-1 is still marked **investigating** at __SEV1__."))
      .toBe("INC-1 is still marked *investigating* at *SEV1*.");
  });

  it("handles several on a line and across lines", () => {
    expect(markdownToMrkdwn("**a** and **b c**\n• **Lead:** <@U1>"))
      .toBe("*a* and *b c*\n• *Lead:* <@U1>");
  });

  it("turns ~~struck~~ into Slack strike", () => {
    expect(markdownToMrkdwn("~~old theory~~ ruled out")).toBe("~old theory~ ruled out");
  });

  it("leaves inline code and fenced blocks as written", () => {
    expect(markdownToMrkdwn("run `a **b** c` then **go**")).toBe("run `a **b** c` then *go*");
    const fenced = "**Log:**\n```\nx = **y**\n__init__\n```\ndone **now**";
    expect(markdownToMrkdwn(fenced)).toBe("*Log:*\n```\nx = **y**\n__init__\n```\ndone *now*");
  });

  it("leaves Slack mrkdwn, snake_case and lone markers alone", () => {
    const plain = "*already bold* _italic_ my__var__name 2 ** 3 a __ b <@U123> <#C1>";
    expect(markdownToMrkdwn(plain)).toBe(plain);
    expect(markdownToMrkdwn("")).toBe("");
  });
});

describe("AI text posted to Slack", () => {
  afterEach(() => vi.restoreAllMocks());

  it("the answerer converts the model's **bold** before it is posted", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(okJson("INC-1 is still marked **investigating**."));
    const a = new OpenAiIncidentAnswerer("sk-test", "gpt-4o-mini");
    expect(await a.answer("is it resolved?", ctx)).toBe("INC-1 is still marked *investigating*.");
  });

  it("the answerer prompt asks for Slack bold", () => {
    expect(answerSystemPrompt(ctx)).toContain("*single asterisks*");
  });

  it("the catch-up writer converts **bold** too", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(okJson("• **Status:** investigating"));
    const w = new OpenAiCatchUpWriter("sk-test", "gpt-4o-mini");
    expect(await w.write({ ctx, messages: [], now: Date.parse("2031-05-05T10:00:00Z") })).toBe("• *Status:* investigating");
  });
});
