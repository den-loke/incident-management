import { describe, expect, it } from "vitest";
import { visibleText } from "../src/incidents/visibleText";

// An update made only of invisible characters is not an update (#483).
describe("visibleText", () => {
  it.each([
    ["", ""],
    ["   ", ""],
    ["​", ""],
    [" ​ ‌‍⁠﻿᠎ ", ""],
    [null, ""],
    [undefined, ""],
  ])("treats %j as empty", (input, expected) => {
    expect(visibleText(input)).toBe(expected);
  });

  it("trims invisible characters from the ends only", () => {
    expect(visibleText("​  rolled back ​")).toBe("rolled back");
    // A joiner inside an emoji sequence is part of what the reader sees.
    expect(visibleText("on it 👩‍💻")).toBe("on it 👩‍💻");
    expect(visibleText("a​b")).toBe("a​b");
  });
});
