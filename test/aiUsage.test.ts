// Model call usage counter (#176): counted for reporting, never a cap.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiCallsToday, recordAiCall } from "../src/ai/usage";
import { OpenAiIntentClassifier } from "../src/incidents/intent";
import { OpenAiIncidentAnswerer, type IncidentContext } from "../src/incidents/answerer";

const DAY = new Date("2031-05-05T10:00:00Z");

const okJson = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { headers: { "content-type": "application/json" } });

describe("ai usage", () => {
  beforeEach(async () => {
    // Only this file's far-future days (shared D1).
    await env.DB.prepare("DELETE FROM ai_usage WHERE day IN ('2031-05-05', '2031-05-06')").run();
  });
  afterEach(() => vi.restoreAllMocks());

  it("counts calls per UTC day with no cap", async () => {
    for (let i = 0; i < 250; i++) await recordAiCall(env as any, DAY);
    expect(await aiCallsToday(env as any, DAY)).toBe(250);
    // A new UTC day starts fresh.
    const next = new Date(DAY.getTime() + 86_400_000);
    await recordAiCall(env as any, next);
    expect(await aiCallsToday(env as any, next)).toBe(1);
  });

  it("swallows a counting error instead of throwing", async () => {
    const broken = { DB: { prepare: () => { throw new Error("d1 down"); } } };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(recordAiCall(broken as any, DAY)).resolves.toBeUndefined();
  });

  it("classifier counts the call and still uses the model", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okJson(JSON.stringify({ action: "severity", severity: "sev2" })));
    let counted = 0;
    const c = new OpenAiIntentClassifier("sk-test", "gpt-4o-mini", async () => void counted++);
    await c.classify("<@UBOT> set severity to sev2");
    expect(counted).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("answerer counts the call and still uses the model", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(okJson("Ada is leading."));
    const ctx = {
      incidentId: "INC-1", name: "Checkout down", status: "investigating", severity: "SEV1", routingPath: "slack",
      createdAt: "2031-05-05T09:00:00Z", resolvedAt: null, roles: [], onCall: null,
      durations: { total_seconds: null, time_to_identify_seconds: null, time_to_resolve_seconds: null }, timeline: [],
    } as unknown as IncidentContext;
    let counted = 0;
    const a = new OpenAiIncidentAnswerer("sk-test", "gpt-4o-mini", async () => void counted++);
    expect(await a.answer("who is leading?", ctx)).toBe("Ada is leading.");
    expect(counted).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
