import { describe, expect, it } from "vitest";
import { savedDifferences, type PostmortemText } from "../web/src/lib/postmortemConflict";

const version = (over: Partial<PostmortemText> = {}): PostmortemText => ({
  summary: "Queue backed up",
  impact: "Slow webhooks",
  root_cause: "Slow consumer",
  contributing_factors: "",
  action_items: [{ description: "Add an alert" }],
  ...over,
});

describe("what a second post-mortem save would replace (#772)", () => {
  it("is empty when both versions read the same", () => {
    expect(savedDifferences(version(), version())).toEqual({ text: {} });
  });

  it("gives the other person's text for each field that differs, and only those", () => {
    const theirs = version({ root_cause: "Theirs", impact: "Their impact" });
    expect(savedDifferences(theirs, version({ root_cause: "Mine" }))).toEqual({
      text: { root_cause: "Theirs", impact: "Their impact" },
    });
  });

  it("still reports a field the other person cleared", () => {
    expect(savedDifferences(version({ summary: "" }), version()).text).toEqual({ summary: "" });
  });

  it("gives the whole stored list when follow-ups were added, reworded or removed", () => {
    const two = version({ action_items: [{ description: "Add an alert" }, { description: "Raise the pool" }] });
    expect(savedDifferences(two, version()).actionItems).toEqual(["Add an alert", "Raise the pool"]);
    expect(savedDifferences(version(), version({ action_items: [{ description: "Reworded" }] })).actionItems).toEqual(["Add an alert"]);
    expect(savedDifferences(version({ action_items: [] }), version()).actionItems).toEqual([]);
  });
});
