import { describe, expect, it } from "vitest";

const source = Object.values(
  import.meta.glob("../web/src/components/OnCallSection.tsx", { query: "?raw", import: "default", eager: true }),
)[0] as string;

// One failed 20-second refresh used to replace the whole On-call page, Ack buttons
// included, and nothing cleared the error when later refreshes worked.
describe("On-call page survives a failed refresh (#781)", () => {
  const page = source.slice(source.indexOf("export function OnCallSection()"));

  it("a good load clears the error", () => {
    expect(page).toMatch(/\.then\(\(r\) => \{\s*setSection\(r\);\s*setErr\(null\);\s*\}\)/);
  });

  it("the error replaces the page only when nothing has loaded yet", () => {
    expect(page).toMatch(/if \(err && !section\) \{\s*return/);
    expect(page).not.toMatch(/if \(err\) \{/);
  });

  it("otherwise the page says it is showing what last loaded", () => {
    expect(page).toContain("showing what last loaded");
  });
});
