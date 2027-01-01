import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { configureSeverityScheme } from "../src/status/severityScheme";
import {
  DEFAULT_DEFINITIONS,
  FULL_MAX,
  SHORT_MAX,
  __resetSeverityDefinitionsCache,
  parseDefinitionEdits,
  refreshSeverityDefinitions,
  saveSeverityDefinitions,
  severityDefinition,
} from "../src/status/severityDefinitions";
import { severityModalView } from "../src/incidents/controls";
import { declareModalView } from "../src/stakeholders/service";
import { dispatchMcp } from "../src/mcp/server";

// Issue #383: the team's own definition of each severity tier, with defaults,
// shown in every picker and editable by any signed-in member.

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";
const URL = "https://x/api/severity-definitions";

async function cookie(user = "U_SEVDEF") {
  return `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: user, team_id: TEAM, name: "Tester" }), SECRET)}`;
}

async function clean() {
  await env.DB.prepare("DELETE FROM severity_definitions").run();
  await env.DB.prepare("DELETE FROM audit_log WHERE action = 'severity_definition.update'").run();
  __resetSeverityDefinitionsCache();
}

describe("severity definitions (#383)", () => {
  beforeEach(clean);
  afterEach(async () => {
    configureSeverityScheme({});
    await clean();
  });

  it("ships a default for every rank, within Slack's limits", () => {
    for (const d of Object.values(DEFAULT_DEFINITIONS)) {
      expect(d.short.length).toBeGreaterThan(0);
      expect(d.short.length).toBeLessThanOrEqual(SHORT_MAX);
      expect(d.full.length).toBeGreaterThan(0);
      expect(d.full.length).toBeLessThanOrEqual(FULL_MAX);
    }
    expect(severityDefinition("sev1")).toEqual(DEFAULT_DEFINITIONS.sev1);
  });

  it("validates edits: tiers in the scheme, both texts, length caps, one line for short", () => {
    expect(parseDefinitionEdits({})).toEqual({ error: "definitions_required" });
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev9", short: "a", full: "b" }] })).toEqual({ error: "invalid_severity" });
    // sev4 is not pickable in the SEV1–3 scheme.
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev4", short: "a", full: "b" }] })).toEqual({ error: "invalid_severity" });
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev1", short: " ", full: "b" }] })).toEqual({ error: "short_and_full_required" });
    // Only zero-width characters is empty too (#513).
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev1", short: "\u200B\u200B", full: "b" }] })).toEqual({ error: "short_and_full_required" });
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev1", short: "a", full: "\u200D\n\u2060" }] })).toEqual({ error: "short_and_full_required" });
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev1", short: "\u200BOutage\u200B", full: "b" }] })).toEqual({
      edits: [{ severity: "sev1", short: "Outage", full: "b" }],
    });
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev1", short: "x".repeat(76), full: "b" }] })).toEqual({ error: "short_too_long" });
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev1", short: "a", full: "x".repeat(501) }] })).toEqual({ error: "full_too_long" });
    expect(
      parseDefinitionEdits({ definitions: [{ severity: "sev1", short: "a", full: "b" }, { severity: "sev1", short: "a", full: "b" }] }),
    ).toEqual({ error: "duplicate_severity" });
    expect(parseDefinitionEdits({ definitions: [{ severity: "sev2", short: "  two\n lines ", full: " Full\r\ntext " }] })).toEqual({
      edits: [{ severity: "sev2", short: "two lines", full: "Full\ntext" }],
    });
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    expect("edits" in parseDefinitionEdits({ definitions: [{ severity: "sev4", short: "a", full: "b" }] })).toBe(true);
  });

  it("Slack severity and declare modals show the short text per option and the full text below", async () => {
    await saveSeverityDefinitions(
      env as any,
      [{ severity: "sev1", short: "Checkout down for some venues", full: "Core ordering is down <!channel> & Engineering joins now." }],
      "web:U_SEVDEF",
    );
    // The declare modal is radio buttons with one guide line, not every definition (#582).
    {
      const blocks = (declareModalView() as { blocks: any[] }).blocks;
      const radio = blocks.find((b) => b.element?.type === "radio_buttons");
      expect(radio.element.options.find((o: any) => o.value === "sev1").description.text).toBe("Checkout down for some venues");
      expect(JSON.stringify(blocks)).not.toContain("Core ordering is down");
    }
    // Change severity uses the same picker (#612): radios with the short line,
    // no paragraphs, nothing preselected, and the current severity on top.
    {
      const blocks = (severityModalView("INC-1", "sev2") as { blocks: any[] }).blocks;
      const radio = blocks.find((b) => b.element?.type === "radio_buttons");
      expect(radio.element.options.find((o: any) => o.value === "sev1").description.text).toBe("Checkout down for some venues");
      expect(radio.element.options.find((o: any) => o.value === "sev3").description.text).toBe(DEFAULT_DEFINITIONS.sev3.short);
      expect(radio.element.initial_option).toBeUndefined();
      expect(JSON.stringify(blocks)).not.toContain("Core ordering is down");
      expect(JSON.stringify(blocks)).toContain("Currently *SEV2");
    }
    // The declare modal's initial option matches an option exactly (Slack rejects it otherwise).
    const declare = (declareModalView() as { blocks: any[] }).blocks.find((b) => b.element?.initial_option);
    expect(declare.element.options).toContainEqual(declare.element.initial_option);
  });

  it("MCP raise_incident and set_severity list each tier with its definition", async () => {
    await saveSeverityDefinitions(env as any, [{ severity: "sev2", short: "Partial", full: "Some venues cannot order." }], "web:U_SEVDEF");
    const list = (await dispatchMcp(env as any, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "t")) as any;
    for (const name of ["raise_incident", "set_severity"]) {
      const desc: string = list.result.tools.find((t: any) => t.name === name).inputSchema.properties.severity.description;
      expect(desc).toContain("SEV2 = Partial (Engineering): Some venues cannot order.");
      expect(desc).toContain(`SEV1 = Major (Engineering): ${DEFAULT_DEFINITIONS.sev1.full}`);
    }
  });

  it("GET needs a session and returns the scheme's tiers with defaults", async () => {
    expect((await SELF.fetch(URL)).status).toBe(401);
    const res = await SELF.fetch(URL, { headers: { Cookie: await cookie() } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.short_max).toBe(75);
    expect(body.tiers.map((t: any) => t.value)).toEqual(["sev1", "sev2", "sev3"]);
    expect(body.tiers[0]).toMatchObject({
      code: "SEV1",
      marker: "Engineering",
      short: DEFAULT_DEFINITIONS.sev1.short,
      default_short: DEFAULT_DEFINITIONS.sev1.short,
      customized: false,
    });
  });

  it("PUT by any signed-in member saves, audits only what changed, and leaves incidents alone", async () => {
    expect((await SELF.fetch(URL, { method: "PUT", body: "{}" })).status).toBe(401);
    const now = new Date().toISOString();
    await env.DB.prepare("DELETE FROM incidents WHERE id = 'INC-SEVDEF'").run();
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, severity, created_at, last_updated_at) VALUES ('INC-SEVDEF', 'Def', 'investigating', 'sev1', ?, ?)",
    ).bind(now, now).run();

    const put = (definitions: unknown) =>
      cookie().then((c) =>
        SELF.fetch(URL, { method: "PUT", headers: { Cookie: c, "content-type": "application/json" }, body: JSON.stringify({ definitions }) }),
      );
    const bad = await put([{ severity: "sev1", short: "x".repeat(80), full: "y" }]);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toBe("short_too_long");

    const res = await put([
      { severity: "sev1", short: "Ordering down", full: "Core ordering or payments down for some venues." },
      { severity: "sev2", short: DEFAULT_DEFINITIONS.sev2.short, full: DEFAULT_DEFINITIONS.sev2.full },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.tiers[0]).toMatchObject({ short: "Ordering down", customized: true, updated_by: "web:U_SEVDEF" });
    expect(body.tiers[1].customized).toBe(false);

    const audit = await env.DB.prepare(
      "SELECT actor, target_id, source, detail FROM audit_log WHERE action = 'severity_definition.update'",
    ).all<{ actor: string; target_id: string; source: string; detail: string }>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results[0]).toMatchObject({ actor: "web:U_SEVDEF", target_id: "sev1", source: "web" });
    expect(JSON.parse(audit.results[0].detail)).toMatchObject({ short: "Ordering down", before_short: DEFAULT_DEFINITIONS.sev1.short });

    const inc = await env.DB.prepare("SELECT severity FROM incidents WHERE id = 'INC-SEVDEF'").first<{ severity: string }>();
    expect(inc?.severity).toBe("sev1");
    await env.DB.prepare("DELETE FROM incidents WHERE id = 'INC-SEVDEF'").run();

    // A fresh cache reads the saved text back from D1.
    __resetSeverityDefinitionsCache();
    await refreshSeverityDefinitions(env as any);
    expect(severityDefinition("sev1").short).toBe("Ordering down");
  });

  it("two people saving different tiers keep both changes (#788)", async () => {
    const put = (definitions: unknown) =>
      cookie().then((c) =>
        SELF.fetch(URL, { method: "PUT", headers: { Cookie: c, "content-type": "application/json" }, body: JSON.stringify({ definitions }) }),
      );
    expect((await put([{ severity: "sev1", short: "A's wording", full: "A full." }])).status).toBe(200);
    // B saves only the tier they edited; the page no longer sends the others.
    const res = await put([{ severity: "sev2", short: "B's wording", full: "B full." }]);
    const body = (await res.json()) as any;
    expect(body.tiers[0].short).toBe("A's wording");
    expect(body.tiers[1].short).toBe("B's wording");
  });
});
