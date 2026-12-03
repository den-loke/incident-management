// Shared daily model budget (#176): web Ask and the Slack bot draw from one cap.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiCallsToday, takeAiCall } from "../src/ai/budget";
import { OpenAiIntentClassifier } from "../src/incidents/intent";
import { AI_LIMIT_NOTE, OpenAiIncidentAnswerer, type IncidentContext } from "../src/incidents/answerer";

const DAY = new Date("2031-05-05T10:00:00Z");

describe("ai budget", () => {
  beforeEach(async () => {
    // Only this file's far-future days (shared D1).
    await env.DB.prepare("DELETE FROM ai_usage WHERE day IN ('2031-05-05', '2031-05-06')").run();
  });
  afterEach(() => vi.restoreAllMocks());

  it("counts calls per UTC day and refuses past the cap", async () => {
    expect(await takeAiCall(env as any, { cap: 2, now: DAY })).toBe(1);
    expect(await takeAiCall(env as any, { cap: 2, now: DAY })).toBe(2);
    expect(await takeAiCall(env as any, { cap: 2, now: DAY })).toBeNull();
    expect(await aiCallsToday(env as any, DAY)).toBe(2);
    // A new UTC day starts fresh.
    const next = new Date(DAY.getTime() + 86_400_000);
    expect(await takeAiCall(env as any, { cap: 2, now: next })).toBe(1);
  });

  it("classifier skips the model and uses rules when the budget is spent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const c = new OpenAiIntentClassifier("sk-test", "gpt-4o-mini", async () => false);
    expect(await c.classify("<@UBOT> set severity to sev1")).toMatchObject({ action: "severity", severity: "sev1" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("answerer skips the model and gives the grounded fallback when the budget is spent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const ctx: IncidentContext = {
      incidentId: "INC-1",
      name: "Checkout down",
      status: "investigating",
      severity: "SEV1",
      roles: [],
      timeline: [],
    } as unknown as IncidentContext;
    const a = new OpenAiIncidentAnswerer("sk-test", "gpt-4o-mini", async () => false);
    const reply = await a.answer("who is leading?", ctx);
    expect(reply.startsWith(AI_LIMIT_NOTE)).toBe(true);
    expect(reply).toContain("INC-1");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
