import { describe, expect, it } from "vitest";

const sources = import.meta.glob("../web/src/components/{McpAgentSettings,FeatureRequestsSection}.tsx", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const source = (name: string) => sources[`../web/src/components/${name}.tsx`];

// A failed load used to tell Engineering they weren't in the team, and leave the
// request list on "Loading…" with every count at 0.
describe("pages make no claims when their list can't load (#793)", () => {
  it("MCP agents: team and token claims wait for a good load", () => {
    const page = source("McpAgentSettings");
    expect(page).toContain("useState<ListResponse | null>(null)");
    expect(page).toContain("{data && (data.can_manage ? (");
    expect(page).toContain("{data && <Card>");
  });

  it("Feature requests: a failed load ends Loading and shows no counts", () => {
    const page = source("FeatureRequestsSection");
    expect(page).toContain("{(loaded || !loadError) && <Card>");
    expect(page).toContain('(loaded ? ` (${counts[key] ?? 0})` : "")');
  });

  it.each(["McpAgentSettings", "FeatureRequestsSection"])("%s offers Try again and keeps the last list", (name) => {
    const page = source(name);
    expect(page).toContain("Try again");
    expect(page).toContain("(showing the last list)");
    expect(page).toMatch(/async function load\(\) \{\s*setLoadError\(""\);/);
  });
});
