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

  it("only src/clients/deps.ts builds outbound clients or decides on fakes", () => {
    // Production code asks deps(env) for Slack, OpenAI, Twilio, Jira and the
    // usergroup client; jira.ts keeps the JIRA_* config reader deps.ts calls.
    const build = /new (WebApi\w+|OpenAi\w+|RestTwilioClient|Fake\w+)\(|\b(integrationsFaked|aiFaked)\(/;
    // AUTH_MODE is about sign-in; whether Slack/OpenAI are faked is FAKE_INTEGRATIONS, in deps.ts.
    const authMode = /\.AUTH_MODE\b/;
    const offenders = Object.entries(sources)
      .filter(([path]) => path !== "../src/clients/deps.ts")
      .filter(([path, text]) => build.test(text) || (authMode.test(text) && !path.startsWith("../src/auth/")))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("tests swap clients through __setDeps, not per-module hooks", () => {
    // The hooks left are not outbound clients built from env: deterministic
    // incident numbers, the Statuspage sink's fetch/sleep, the partner-feed
    // fetch, and the two Slack users.list readers (which cache their result).
    const allowed = new Set([
      "../src/clients/deps.ts:__setDeps",
      "../src/clients/deps.ts:__resetDeps",
      "../src/counter.ts:__setNextIncidentNumber",
      "../src/status/statuspageGate.ts:__setStatuspageOptions",
      "../src/oncall/partnerMonitor.ts:__setPartnerFetch",
      "../src/slack/people.ts:__setPeopleFetch",
      "../src/slack/directory.ts:__setDirectoryFetch",
    ]);
    const hooks = Object.entries(sources).flatMap(([path, text]) =>
      [...text.matchAll(/export (?:function|const|let) (__\w+)/g)].map((m) => `${path}:${m[1]}`),
    );
    expect(hooks.filter((h) => !allowed.has(h))).toEqual([]);
  });

  it("drill vs real for outside systems and real people is asked of the drill policy", () => {
    // Reading the real rotation for an incident must go through onCallFor, so a
    // drill (or an unreadable incident) can never name a real engineer.
    const rotation = /\b(whoIsOnCall|nextResponder)\(/;
    const rotationOk = (path: string) => path.startsWith("../src/oncall/") || path === "../src/incidents/drillPolicy.ts";
    // Anything that uses the Jira or Statuspage client must check mayReach.
    const outside = /\.issueTracker\b|\b(buildIssueTracker|buildStatuspageSink)\(/;
    const definesOutside = new Set(["../src/clients/jira.ts", "../src/clients/deps.ts"]);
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
