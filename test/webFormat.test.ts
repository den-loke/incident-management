import { describe, expect, it } from "vitest";
import { fmt, fmtDate, isOverdue, startingStatus } from "../web/src/lib/format";

describe("web date formatting (#217)", () => {
  it("omits the year for this year and adds it otherwise", () => {
    const y = new Date().getFullYear();
    expect(fmt(new Date(y, 5, 1, 14, 10).toISOString())).toBe("1 Jun, 2:10 pm");
    expect(fmt(new Date(y - 1, 2, 9, 11, 5).toISOString())).toBe(`9 Mar ${y - 1}, 11:05 am`);
    expect(fmtDate(new Date(y - 1, 2, 9).toISOString())).toBe(`9 Mar ${y - 1}`);
  });
  it("returns unparseable input unchanged", () => {
    expect(fmt("junk")).toBe("junk");
  });
});

describe("action item overdue (#283)", () => {
  const now = Date.parse("2026-12-04T00:00:00Z");
  it("is overdue only when open with a due date in the past", () => {
    expect(isOverdue({ done: false, due_at: "2026-12-03T12:00:00.000Z" }, now)).toBe(true);
    expect(isOverdue({ done: false, due_at: "2026-12-05T12:00:00.000Z" }, now)).toBe(false);
    expect(isOverdue({ done: true, due_at: "2026-12-01T12:00:00.000Z" }, now)).toBe(false);
    expect(isOverdue({ done: false, due_at: null }, now)).toBe(false);
  });
});

describe("Post update starting status (#754)", () => {
  it("starts on the incident's own status", () => {
    expect(startingStatus("investigating")).toBe("investigating");
    expect(startingStatus("identified")).toBe("identified");
    expect(startingStatus("monitoring")).toBe("monitoring");
  });
  it("falls back to investigating when unknown", () => {
    expect(startingStatus(undefined)).toBe("investigating");
    expect(startingStatus("resolved")).toBe("investigating");
  });
});
