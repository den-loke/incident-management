import { describe, expect, it } from "vitest";
import { fmtDueDay } from "../web/src/lib/format";

// #743: the due label is the stored calendar day, whatever zone the viewer is in.
describe("fmtDueDay", () => {
  it("reads the UTC date part without a time zone conversion", () => {
    const y = new Date().getFullYear() + 1; // not the current year, so the label shows it
    expect(fmtDueDay(`${y}-01-15T12:00:00.000Z`)).toBe(`15 Jan ${y}`);
    expect(fmtDueDay(`${y}-01-15`)).toBe(`15 Jan ${y}`);
    expect(fmtDueDay(`${y}-01-15T00:00:00.000Z`)).toBe(`15 Jan ${y}`);
    expect(fmtDueDay(`${y}-01-15T23:59:59.000Z`)).toBe(`15 Jan ${y}`);
  });

  it("omits the year for the current year", () => {
    const y = new Date().getFullYear();
    expect(fmtDueDay(`${y}-03-02T12:00:00.000Z`)).toBe("2 Mar");
  });

  it("returns unparseable input as-is", () => {
    expect(fmtDueDay("soon")).toBe("soon");
    expect(fmtDueDay("2027-13-01")).toBe("2027-13-01");
  });
});
