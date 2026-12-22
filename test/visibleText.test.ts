import { describe, expect, it } from "vitest";
import { compareKey, visibleText } from "../src/incidents/visibleText";

// An update made only of invisible characters is not an update (#483).
describe("visibleText", () => {
  it.each([
    ["", ""],
    ["   ", ""],
    ["\u200B", ""],
    [" \u200B \u200C\u200D\u2060\uFEFF\u180E ", ""],
    [null, ""],
    [undefined, ""],
  ])("treats %j as empty", (input, expected) => {
    expect(visibleText(input)).toBe(expected);
  });

  it("trims invisible characters from the ends only", () => {
    expect(visibleText("\u200B  rolled back \u200B")).toBe("rolled back");
    // A joiner inside an emoji sequence is part of what the reader sees.
    expect(visibleText("on it 👩\u200D💻")).toBe("on it 👩\u200D💻");
    expect(visibleText("a\u200Bb")).toBe("a\u200Bb");
  });
});

// Same-text checks ignore zero-width characters anywhere (#515).
describe("compareKey", () => {
  it("drops zero-width characters inside the text", () => {
    expect(compareKey("U\u200BK")).toBe("UK");
    expect(compareKey("\u200Ba\u200Cb\u2060c\u180Ed\uFEFFe\u200D")).toBe("abcde");
    expect(compareKey("\u200B\u200B")).toBe("");
    expect(compareKey(null)).toBe("");
  });
  it("keeps a joiner inside an emoji sequence", () => {
    expect(compareKey("on it 👩\u200D💻")).toBe("on it 👩\u200D💻");
    expect(compareKey("👋🏽\u200D💻")).toBe("👋🏽\u200D💻");
    expect(compareKey("a\u200D💻")).toBe("a💻");
  });
});
