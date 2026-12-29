import { describe, it, expect } from "vitest";
import { relativeSeverityStep, stepSeverity } from "../src/incidents/intent";

describe("relative severity requests (#723)", () => {
  it("reads up and down", () => {
    for (const t of ["<@UBOT> bump it up one level", "raise the severity by one", "escalate the severity", "bump severity up"]) {
      expect(relativeSeverityStep(t), t).toBe(1);
    }
    for (const t of ["downgrade the severity one notch", "lower the severity", "bring it down a level"]) {
      expect(relativeSeverityStep(t), t).toBe(-1);
    }
  });
  it("leaves other messages alone", () => {
    for (const t of ["escalate to <@U123>", "set severity to sev1", "what is the severity?", "make it sev2"]) {
      expect(relativeSeverityStep(t), t).toBeNull();
    }
  });
  it("steps along the scale", () => {
    expect(stepSeverity("sev2", 1)).toBe("sev1");
    expect(stepSeverity("sev2", -1)).toBe("sev3");
    expect(stepSeverity("sev1", 1)).toBeNull();
    expect(stepSeverity("sev3", -1)).toBeNull();
  });
});
