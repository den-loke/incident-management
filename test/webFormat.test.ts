import { describe, expect, it } from "vitest";
import { fmt, fmtDate } from "../web/src/lib/format";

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
