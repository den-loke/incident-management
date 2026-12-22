import { describe, expect, it } from "vitest";
import { isRepeatSummary } from "../src/incidents/summaryDedupe";

describe("isRepeatSummary (#219)", () => {
  const a = "We've identified the cause as a bad config push to the checkout pool and are rolling it back now.";
  it("flags a near word-for-word repeat", () => {
    expect(isRepeatSummary(a, "We have identified the cause: a bad config push to the checkout pool. We're rolling it back now.")).toBe(true);
    expect(isRepeatSummary(a, a)).toBe(true);
  });
  it("lets a summary with new information through", () => {
    expect(isRepeatSummary(a, "The rollback finished and error rates are back to normal. We are monitoring for 30 minutes before resolving.")).toBe(false);
  });
  it("never treats the first summary as a repeat", () => {
    expect(isRepeatSummary(null, a)).toBe(false);
    expect(isRepeatSummary("", a)).toBe(false);
  });
});
