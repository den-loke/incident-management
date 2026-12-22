import { describe, it, expect } from "vitest";
import { capAlertTitle, normaliseAlertSeverity, MAX_ALERT_TITLE } from "../src/oncall/alerts";

describe("alert input validation (#330)", () => {
  it("keeps known severities, normalised", () => {
    expect(normaliseAlertSeverity("SEV2")).toBe("sev2");
    expect(normaliseAlertSeverity(" sev1 ")).toBe("sev1");
  });
  it("drops unknown severities", () => {
    expect(normaliseAlertSeverity("sev9")).toBeUndefined();
    expect(normaliseAlertSeverity("<!channel>")).toBeUndefined();
    expect(normaliseAlertSeverity(undefined)).toBeUndefined();
  });
  it("truncates long titles with an ellipsis", () => {
    const t = capAlertTitle("x".repeat(5000));
    expect(Array.from(t).length).toBe(MAX_ALERT_TITLE);
    expect(t.endsWith("…")).toBe(true);
    expect(capAlertTitle("short")).toBe("short");
  });
});
