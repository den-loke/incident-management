import { describe, expect, it } from "vitest";
import { keyWords, nearCopy, mergeIntoExisting } from "../src/postmortem/service";
import type { PostmortemWithItems } from "../src/postmortem/types";

const twin = (a: string, b: string) => nearCopy(keyWords(a), keyWords(b));

describe("near-copy follow-ups (#443)", () => {
  it("treats a reworded suggestion as a copy", () => {
    expect(twin("Review cache node logs and metrics to identify the trigger", "Review cache node logs and metrics from before the restart")).toBe(true);
    expect(twin("Review cache node logs and metrics to identify the trigger", "Inspect the cache node logs and metrics before the restart")).toBe(true);
    expect(twin("Rotate the API keys", "Rotate API keys now")).toBe(true);
    expect(twin("Quantify the scope and duration of the elevated error rate", "Measure the scope and duration of the elevated error rate")).toBe(true);
  });

  it("keeps follow-ups on a different topic", () => {
    expect(twin("Review cache node logs and metrics", "Add an alert on cache node memory")).toBe(false);
    expect(twin("Add alerting", "Add alerting for cache node memory pressure")).toBe(false);
    expect(twin("Add a canary for cache node restarts", "Review cache node logs and metrics")).toBe(false);
    expect(twin("Update the runbook", "Update the status page template")).toBe(false);
    // Too few key words to judge: never dropped.
    expect(twin("Fix it", "Fix it now")).toBe(false);
  });

  it("drops only the twin, not the new suggestion, when merging", () => {
    const existing = {
      summary: "s",
      impact: "",
      root_cause: "",
      contributing_factors: "",
      action_items: [{ id: 7, description: "Quantify the scope and duration of the elevated error rate", source: "ai", owner: "Sam" }],
    } as unknown as PostmortemWithItems;
    const merged = mergeIntoExisting(
      existing,
      {
        summary: "s2",
        impact: "",
        root_cause: "",
        contributing_factors: "",
        action_items: [
          { description: "Measure the scope and duration of the elevated error rate", source: "ai" },
          { description: "Add a canary for cache node restarts", source: "ai" },
        ],
      },
      { rewriteText: true },
    );
    expect(merged.action_items).toEqual([
      { id: 7, description: "Quantify the scope and duration of the elevated error rate" },
      { description: "Add a canary for cache node restarts", source: "ai" },
    ]);
  });
});
