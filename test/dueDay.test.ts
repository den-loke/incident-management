import { describe, it, expect } from "vitest";
import { daysOverdue, isOverdueAt } from "../src/postmortem/due";
import { isOverdue } from "../web/src/lib/format";

describe("due day rule (#694)", () => {
  const due = "2026-01-05T12:00:00.000Z";
  it("is not overdue on the due day, even after noon UTC", () => {
    expect(isOverdueAt(due, new Date("2026-01-05T11:59:00Z"))).toBe(false);
    expect(isOverdueAt(due, new Date("2026-01-05T12:01:00Z"))).toBe(false);
    expect(isOverdueAt(due, new Date("2026-01-05T23:59:00Z"))).toBe(false);
  });
  it("is overdue by one day once the day has ended", () => {
    expect(isOverdueAt(due, new Date("2026-01-06T00:00:00Z"))).toBe(true);
    expect(daysOverdue(due, new Date("2026-01-06T09:00:00Z"))).toBe(1);
    expect(daysOverdue(due, new Date("2026-01-08T09:00:00Z"))).toBe(3);
  });
  it("treats a plain date or midnight the same as noon", () => {
    expect(isOverdueAt("2026-01-05", new Date("2026-01-05T09:00:00Z"))).toBe(false);
    expect(isOverdueAt("2026-01-05T00:00:00.000Z", new Date("2026-01-05T09:00:00Z"))).toBe(false);
    expect(isOverdueAt("2026-01-05", new Date("2026-01-06T00:00:01Z"))).toBe(true);
  });
  it("web rule matches", () => {
    expect(isOverdue({ done: false, due_at: due }, Date.parse("2026-01-05T12:01:00Z"))).toBe(false);
    expect(isOverdue({ done: false, due_at: due }, Date.parse("2026-01-06T00:00:01Z"))).toBe(true);
    expect(isOverdue({ done: true, due_at: due }, Date.parse("2026-02-01T00:00:00Z"))).toBe(false);
  });
});
