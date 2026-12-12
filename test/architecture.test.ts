// Architecture rules that are cheap to break by accident and expensive to find
// later. See docs/ARCHITECTURE.md.
import { describe, expect, it } from "vitest";

// Every source file's text, bundled at transform time (tests run inside
// workerd, which has no filesystem).
const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

/** Statements that write the `incidents` table (not incident_updates etc.), across line breaks. */
const INCIDENT_WRITE = /\b(?:UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM)\s+incidents\b/i;
/** The only files allowed to write `incidents` (#417). */
const INCIDENT_WRITERS = new Set([
  "../src/incidents/store.ts", // every named setter
  "../src/status/internalSink.ts", // lifecycle insert and status, by design
]);
function incidentWriteOffenders(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([path, text]) => !INCIDENT_WRITERS.has(path) && INCIDENT_WRITE.test(text))
    .map(([path]) => path);
}

/** Statements that write `oncall_alerts` (not oncall_alert_messages), across line breaks. */
const ALERT_WRITE = /\b(?:UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM)\s+oncall_alerts\b/i;
/** The only file allowed to write `oncall_alerts` (#432). */
const ALERT_WRITERS = new Set(["../src/oncall/alertStore.ts"]);
function alertWriteOffenders(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([path, text]) => !ALERT_WRITERS.has(path) && ALERT_WRITE.test(text))
    .map(([path]) => path);
}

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
      "../src/http/routes/postmortem.ts", // only asks whether Jira is configured (`!== null`), never sends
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
    // In the HTTP routes (src/http/routes, #421) only two kinds of route read
    // the raw body: the signed Slack/alert webhooks (signatures are over the
    // exact bytes, via .text()) and the MCP endpoint, which answers JSON-RPC
    // parse errors itself.
    const http = Object.entries(sources).filter(([p]) => p === "../src/index.ts" || p.startsWith("../src/http/routes/"));
    expect(http.length).toBeGreaterThan(5);
    expect(http.filter(([, t]) => /request\.json\(\)/.test(t)).map(([p]) => p)).toEqual(["../src/http/routes/mcp.ts"]);
    expect(sources["../src/http/routes/mcp.ts"].match(/request\.json\(\)/g) ?? []).toHaveLength(1);
    expect(http.filter(([, t]) => /request\.formData\(\)/.test(t)).map(([p]) => p)).toEqual([]);
  });

  it("only the incident store (and the internal sink) write the incidents row (#417)", () => {
    expect(incidentWriteOffenders(sources)).toEqual([]);
    // The rule is not vacuous: it sees the store's writes and the sink's insert…
    expect(INCIDENT_WRITE.test(sources["../src/incidents/store.ts"])).toBe(true);
    expect(INCIDENT_WRITE.test(sources["../src/status/internalSink.ts"])).toBe(true);
    // …and a planted write anywhere else fails it, however it is spelled.
    const planted = {
      ...sources,
      "../src/incidents/planted.ts": 'await db.run(`\n  update   incidents\n SET severity = ?`, [s]);',
      "../src/web/planted.ts": 'env.DB.prepare("DELETE FROM incidents WHERE id = ?")',
      "../src/web/planted2.ts": 'env.DB.prepare("INSERT OR REPLACE INTO incidents (id) VALUES (?)")',
    };
    expect(incidentWriteOffenders(planted)).toEqual([
      "../src/incidents/planted.ts",
      "../src/web/planted.ts",
      "../src/web/planted2.ts",
    ]);
    // Other tables that merely start with "incident" are not the incidents row.
    expect(
      incidentWriteOffenders({ "../src/x.ts": 'run("UPDATE incident_updates SET body = ?"); run("INSERT INTO incident_roles")' }),
    ).toEqual([]);
  });

  it("only the alert store writes oncall_alerts (#432)", () => {
    expect(alertWriteOffenders(sources)).toEqual([]);
    expect(ALERT_WRITE.test(sources["../src/oncall/alertStore.ts"])).toBe(true);
    const planted = {
      ...sources,
      "../src/oncall/planted.ts": 'await db.run(`\n  update   oncall_alerts\n SET incident_id = ?`, [i]);',
      "../src/incidents/planted.ts": 'env.DB.prepare("INSERT OR IGNORE INTO oncall_alerts (id) VALUES (?)")',
      "../src/web/planted.ts": 'env.DB.prepare("DELETE FROM oncall_alerts WHERE id = ?")',
    };
    expect(alertWriteOffenders(planted)).toEqual([
      "../src/oncall/planted.ts",
      "../src/incidents/planted.ts",
      "../src/web/planted.ts",
    ]);
    // Its sibling tables are not the alert row.
    expect(
      alertWriteOffenders({ "../src/x.ts": 'run("INSERT INTO oncall_alert_messages"); run("UPDATE oncall_escalations SET acked_at = ?")' }),
    ).toEqual([]);
  });

  it("agents change severity and regions through the same setters as web and Slack (#417)", () => {
    expect(sources["../src/incident.ts"]).not.toMatch(/setSeverityIfOpen|setRegionsIfOpen/);
    expect(sources["../src/incidents/commands.ts"]).not.toMatch(/setSeverityIfOpen|setRegionsIfOpen/);
    const mcp = sources["../src/mcp/server.ts"];
    expect(mcp).toMatch(/\bsetSeverity\(env,/);
    expect(mcp).toMatch(/\bsetIncidentRegions\(env,/);
  });

  it("real vs fake integrations is decided in one place, src/clients/deps.ts (#420)", () => {
    // AUTH_MODE is about sign-in; only the auth module and the client registry
    // may read it. Everything else asks useFakeIntegrations / slackClientFor.
    const allowed = new Set(["../src/clients/deps.ts", "../src/auth/oidc.ts"]);
    const offenders = Object.entries(sources)
      .filter(([path, text]) => !allowed.has(path) && /AUTH_MODE\s*===/.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
