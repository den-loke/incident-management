import { describe, expect, it } from "vitest";

const sources = import.meta.glob("../web/src/App.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const app = sources["../web/src/App.tsx"];

// The route /incidents/:id stays mounted when only the id changes, so without a key
// an editor opened on one incident stays open on the next and saves the first one's values.
describe("incident page (#755)", () => {
  it("starts fresh for each incident: every IncidentDetailPage is keyed by the incident id", () => {
    const uses = app.match(/<IncidentDetailPage\b[^>]*/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.filter((use) => !/\skey=\{id\}/.test(use))).toEqual([]);
  });
});
