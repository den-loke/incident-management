import { describe, expect, it } from "vitest";
import { overrideBlocked, overrideChoices, overrideErrorText, overridePick } from "../web/src/lib/oncallOverride";

const source = Object.values(
  import.meta.glob("../web/src/components/OnCallSection.tsx", { query: "?raw", import: "default", eager: true }),
)[0] as string;

const paused = { id: "U_PAUSED", active: 0 };
const ann = { id: "U_ANN", active: 1 };
const bob = { id: "U_BOB", active: 1 };

describe("on-call override form (#789)", () => {
  it("offers only active people, so it starts on the first active one", () => {
    expect(overrideChoices([paused, ann, bob])).toEqual([ann, bob]);
  });

  it("asks again when the chosen person is paused while the form is open", () => {
    expect(overridePick([ann, bob], "U_BOB")).toBe("U_BOB");
    expect(overridePick([ann], "U_BOB")).toBe("");
  });

  it("can't be opened when nobody can cover, and says why", () => {
    expect(overrideBlocked([])).toMatch(/Add someone/);
    expect(overrideBlocked([paused])).toMatch(/paused/);
    expect(overrideBlocked([paused, ann])).toBeUndefined();
  });

  it("explains a refused person in plain words", () => {
    expect(overrideErrorText("inactive_responder")).toMatch(/paused/);
    expect(overrideErrorText("unknown_responder")).toMatch(/no longer on the rotation/);
    expect(overrideErrorText("something_else")).toBe("something_else");
  });

  it("the form uses these and no longer advises pausing someone to cover", () => {
    const form = source.slice(source.indexOf("function OverrideDialog("), source.indexOf("function EscalationPathDiagram("));
    expect(form).toContain("choices.map(");
    expect(form).not.toContain("section.responders.map(");
    expect(form).not.toContain("only cover overrides");
  });
});
