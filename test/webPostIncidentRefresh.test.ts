import { describe, expect, it } from "vitest";

const sources = import.meta.glob("../web/src/**/*.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const source = (name: string) => sources[`../web/src/${name}`];

// The checklist and the post-mortem load separately. Shown side by side without this
// wiring, the page said "Still a draft" above a post-mortem marked Published.
describe("post-incident checklist follows the post-mortem (#777)", () => {
  it("pages show the checklist only through PostIncidentSection, which ties the two together", () => {
    const users = Object.entries(sources)
      .filter(([, text]) => /<PostIncidentFlowSection\b/.test(text))
      .map(([path]) => path);
    expect(users).toEqual(["../web/src/components/PostIncidentSection.tsx"]);
    const both = source("components/PostIncidentSection.tsx");
    expect(both).toMatch(/<PostIncidentFlowSection\b[^>]*\srefreshKey=\{actions\}/);
    expect(both).toMatch(/<PostmortemSection\b.*\sonAction=\{\(\) => setActions\(/);
  });

  it("the checklist reloads after a post-mortem action and on the page's own refresh", () => {
    expect(source("components/PostIncidentFlowSection.tsx")).toMatch(/\[incidentId, refreshKey, tick\]/);
  });

  it("the post-mortem reports every action, including one that failed part way", () => {
    expect(source("components/PostmortemSection.tsx")).toMatch(/finally \{\s*setBusy\(false\);\s*onAction\?\.\(\);/);
  });
});
