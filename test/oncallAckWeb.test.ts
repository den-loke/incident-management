import { describe, expect, it } from "vitest";
import { ackRefusalText, canAckAlert } from "../web/src/lib/oncallAck";

const row = (level: number, acked_at: string | null = null) => ({ level, acked_at });

describe("web On-call Ack button (#469)", () => {
  it("is hidden for a firing alert that paged nobody (external notice)", () => {
    expect(canAckAlert({ status: "firing", trail: [] })).toBe(false);
  });

  it("is shown while the current level is unacked", () => {
    expect(canAckAlert({ status: "firing", trail: [row(1)] })).toBe(true);
    expect(canAckAlert({ status: "firing", trail: [row(1, "2026-12-13T00:00:00Z"), row(2)] })).toBe(true);
  });

  it("is hidden once the current level is acked, or the alert is not firing", () => {
    expect(canAckAlert({ status: "firing", trail: [row(1), row(2, "2026-12-13T00:00:00Z")] })).toBe(false);
    expect(canAckAlert({ status: "ack", trail: [row(1)] })).toBe(false);
  });

  it("explains a refused ack in plain words", () => {
    expect(ackRefusalText("no_open_escalation")).toMatch(/nobody was paged/);
    expect(ackRefusalText("already_acked")).toMatch(/Already acknowledged/);
    expect(ackRefusalText("alert_recovered")).toMatch(/already recovered/);
  });
});
