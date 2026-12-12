// Architecture rules that are cheap to break by accident and expensive to find
// later. See docs/ARCHITECTURE.md.
import { describe, expect, it } from "vitest";

// Every source file's text, bundled at transform time (tests run inside
// workerd, which has no filesystem).
const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

describe("architecture", () => {
  it("can see the source tree", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(Object.keys(sources)).toContain("../src/incidents/drillPolicy.ts");
  });

  it("drill vs real for outside systems and real people is asked of the drill policy (#418)", () => {
    // Reading the real rotation for an incident must go through onCallFor, so a
    // drill (or an unreadable incident) can never name a real engineer. The
    // on-call module itself works on alerts, which carry their own is_drill.
    const rotation = /\b(whoIsOnCall|nextResponder)\(/;
    const rotationOk = (path: string) => path.startsWith("../src/oncall/") || path === "../src/incidents/drillPolicy.ts";
    // Anything that builds the Jira or Statuspage client must check mayReach.
    const outside = /\b(buildIssueTracker|buildStatuspageSink)\(/;
    const outsideOk = new Set([
      "../src/clients/jira.ts", // defines buildIssueTracker
      "../src/index.ts", // only asks whether Jira is configured (`!== null`), never sends
    ]);
    const offenders = Object.entries(sources)
      .filter(
        ([path, text]) =>
          (rotation.test(text) && !rotationOk(path)) ||
          (outside.test(text) && !outsideOk.has(path) && !/\bmayReach\(/.test(text)),
      )
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("web routes read request bodies only through Body (src/http/validate.ts) (#419)", () => {
    // `readJson` coerced or dropped a wrong-typed field; nothing may bring it back.
    expect(Object.entries(sources).filter(([, text]) => /\breadJson\(/.test(text)).map(([p]) => p)).toEqual([]);
    expect(sources["../src/requests/api.ts"]).not.toMatch(/request\.(json|text|formData)\(\)/);
    // In src/index.ts only two kinds of route read the raw body: the signed
    // Slack/Twilio webhooks (signatures are over the exact bytes, via .text())
    // and the MCP endpoint, which answers JSON-RPC parse errors itself.
    const index = sources["../src/index.ts"];
    expect(index.match(/request\.json\(\)/g) ?? []).toHaveLength(1);
    expect(index).not.toMatch(/request\.formData\(\)/);
  });
});
