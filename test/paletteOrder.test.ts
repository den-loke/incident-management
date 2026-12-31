import { describe, expect, it } from "vitest";
import { orderPaletteRows, type OrderableRow } from "../web/src/lib/paletteOrder";

// #758: Enter must run the row that is highlighted, so the list is sorted into drawn order once.
const row = (group: OrderableRow["group"], title: string, keywords = ""): OrderableRow => ({ group, title, keywords });
const build = [
  row("Navigation", "Go to Status", "/"),
  row("Navigation", "Go to On-call", "/on-call"),
  row("Navigation", "Go to Teams", "/teams"),
  row("Actions", "Declare incident", "new create open raise"),
  row("Incidents", "INC-9 — Total east-coast mobile slowness, all calls", "INC-9 slowness"),
];

describe("orderPaletteRows", () => {
  it("with nothing typed, draws Actions, Incidents, Navigation and Declare is first", () => {
    const out = orderPaletteRows(build, "");
    expect(out.map((r) => r.group)).toEqual(["Actions", "Incidents", "Navigation", "Navigation", "Navigation"]);
    expect(out[0].title).toBe("Declare incident");
  });

  it("typing a page name puts that page first, not a loosely matching incident", () => {
    expect(orderPaletteRows(build, "on-call")[0].title).toBe("Go to On-call");
    expect(orderPaletteRows(build, "teams")[0].title).toBe("Go to Teams");
  });

  it("keeps Ask first when it leads and last when it trails", () => {
    const ask = row("Ask", "Ask: why");
    expect(orderPaletteRows([ask, ...build], "why is it down")[0].group).toBe("Ask");
    expect(orderPaletteRows([...build, ask], "teams").at(-1)?.group).toBe("Ask");
  });

  it("is stable inside a group", () => {
    const out = orderPaletteRows(build, "").filter((r) => r.group === "Navigation");
    expect(out.map((r) => r.title)).toEqual(["Go to Status", "Go to On-call", "Go to Teams"]);
  });
});
