// #437: "set status resolved" (and similar) starts the joint resolve request
// instead of being dropped to `unknown` and answered with "I can't change the
// incident status here".
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiIntentClassifier, isResolveStatusCommand, normalizeIntent, ruleClassify } from "../src/incidents/intent";

const modelSays = (intent: object) =>
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(intent) } }] }), {
      headers: { "content-type": "application/json" },
    }),
  );

describe("resolve-status phrasings (#437)", () => {
  afterEach(() => vi.restoreAllMocks());

  const commands = [
    "<@UBOT> set status resolved",
    "<@UBOT> set status to Resolved",
    "<@UBOT> status: resolved",
    "<@UBOT> mark as resolved: cdn purged",
    "<@UBOT> mark this as resolved",
    "<@UBOT> please set the status to closed",
    "<@UBOT> change incident status to resolved",
  ];

  it.each(commands)("%s is a resolve command", (raw) => {
    expect(isResolveStatusCommand(raw)).toBe(true);
    expect(ruleClassify(raw).action).toBe("resolve");
  });

  it.each([
    "<@UBOT> is the status resolved?",
    "<@UBOT> has it been resolved",
    "<@UBOT> set status monitoring",
    "<@UBOT> update: customers say it is not resolved yet",
    "<@UBOT> what's the status",
  ])("%s is not a resolve command", (raw) => {
    expect(isResolveStatusCommand(raw)).toBe(false);
  });

  it.each(commands)("the model classifier turns %s into the resolve request, whatever it returned", async (raw) => {
    for (const said of [{ action: "unknown" }, { action: "status", status: "resolved" }, { action: "update", text: "resolved" }]) {
      modelSays(said);
      const intent = await new OpenAiIntentClassifier("sk-test", "gpt-4o-mini").classify(raw);
      expect(intent.action).toBe("resolve");
      vi.restoreAllMocks();
    }
  });

  it("keeps the note typed after the status", async () => {
    modelSays({ action: "unknown" });
    const intent = await new OpenAiIntentClassifier("sk-test", "gpt-4o-mini").classify("<@UBOT> set status resolved: cdn purged");
    expect(intent).toEqual({ action: "resolve", text: "cdn purged" });
  });

  it("a model status outside the open statuses is never applied as a status", () => {
    expect(normalizeIntent("<@UBOT> done here", { action: "status", status: "closed" as never })).toEqual({ action: "resolve", text: undefined });
    expect(normalizeIntent("<@UBOT> park it", { action: "status", status: "paused" as never })).toEqual({ action: "unknown" });
    expect(normalizeIntent("<@UBOT> set status monitoring", { action: "status", status: "monitoring" })).toEqual({ action: "status", status: "monitoring" });
  });

  it("a question about resolution is still answered, not acted on", async () => {
    modelSays({ action: "unknown" });
    expect((await new OpenAiIntentClassifier("sk-test", "gpt-4o-mini").classify("<@UBOT> is the status resolved?")).action).toBe("unknown");
  });
});
