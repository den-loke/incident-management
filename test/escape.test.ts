import { describe, expect, it } from "vitest";
import { defuseUpdateMarkup } from "../src/slack/escape";

describe("defuseUpdateMarkup (#634)", () => {
  it("turns mentions into plain text", () => {
    expect(defuseUpdateMarkup("hi <@U123ABC> and <@W9|bob> see <#C0123|ops>")).toBe("hi @U123ABC and @W9 see #ops");
  });
  it("shows the real address of a labelled link", () => {
    expect(defuseUpdateMarkup("<https://evil.example|click me>")).toBe("click me (https://evil.example)");
    expect(defuseUpdateMarkup("<https://ok.example>")).toBe("https://ok.example");
  });
  it("still defuses broadcasts and leaves plain text alone", () => {
    expect(defuseUpdateMarkup("<!channel> *bold* A & B")).toBe("@\u200bchannel *bold* A & B");
  });
});
