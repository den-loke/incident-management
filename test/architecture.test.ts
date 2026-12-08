/// <reference types="vite/client" />
// Architecture rules that are cheap to break by accident and expensive to find
// later. See docs/ARCHITECTURE.md §2 ("How incident writes are serialized").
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
    expect(Object.keys(sources)).toContain("../src/incidents/store.ts");
  });

  it("only the incident store (and the status sink) writes the incidents table", () => {
    // The status sink is the status owner: it inserts the row at declare and
    // moves status/resolved_at through the lifecycle. Everything else goes
    // through src/incidents/store.ts, where each racing write is a guarded swap.
    const allowed = new Set(["../src/incidents/store.ts", "../src/status/internalSink.ts"]);
    const write = /\b(UPDATE|INSERT\s+(OR\s+\w+\s+)?INTO|DELETE\s+FROM|REPLACE\s+INTO)\s+incidents\b/i;
    const offenders = Object.entries(sources)
      .filter(([path, text]) => !allowed.has(path) && write.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("web routes read request bodies only through Body (src/http/validate.ts)", () => {
    // Webhooks read the raw bytes on purpose: signatures are over the exact body.
    const allowed = new Set(["../src/http/routes/webhooks.ts"]);
    const direct = /request\.(json|text|formData)\(\)|\breadJson\(/;
    const offenders = Object.entries(sources)
      .filter(([path]) => path.startsWith("../src/http/routes/") || path === "../src/requests/api.ts")
      .filter(([path, text]) => !allowed.has(path) && direct.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("only src/clients/deps.ts builds a real Slack client or decides on fakes", () => {
    const build = /new WebApiSlackClient\(/;
    // AUTH_MODE is about sign-in; whether Slack/OpenAI are faked is decided in deps.ts.
    const authMode = /\.AUTH_MODE\b/;
    const offenders = Object.entries(sources)
      .filter(([path]) => path !== "../src/clients/deps.ts")
      .filter(([path, text]) => build.test(text) || (authMode.test(text) && !path.startsWith("../src/auth/")))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("drill vs real for outside systems and real people is asked of the drill policy", () => {
    // Reading the real rotation for an incident must go through onCallFor, so a
    // drill (or an unreadable incident) can never name a real engineer.
    const rotation = /\b(whoIsOnCall|nextResponder)\(/;
    const rotationOk = (path: string) => path.startsWith("../src/oncall/") || path === "../src/incidents/drillPolicy.ts";
    // Anything that builds the Jira or Statuspage client must check mayReach.
    const outside = /\b(buildIssueTracker|buildStatuspageSink)\(/;
    const definesOutside = new Set(["../src/clients/jira.ts"]);
    const offenders = Object.entries(sources)
      .filter(
        ([path, text]) =>
          (rotation.test(text) && !rotationOk(path)) ||
          (outside.test(text) && !definesOutside.has(path) && !/\bmayReach\(/.test(text)),
      )
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
