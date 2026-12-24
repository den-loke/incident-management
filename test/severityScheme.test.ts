import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  configureSeverityScheme,
  labelIn,
  parseSeverity,
  pickerLabel,
  selectableSeverities,
  severityCode,
  severitySchemeView,
  tierMarker,
} from "../src/status/severityScheme";
import { SEVERITY_LABEL, responseFor } from "../src/status/types";
import { invalidSeverityLevel, invalidSeverityReply, severityInText } from "../src/incidents/intent";
import { severityModalView } from "../src/incidents/controls";
import { dispatchMcp } from "../src/mcp/server";
import { leftOutNotice } from "../src/incidents/otherCommands";

const reset = () => configureSeverityScheme({});

describe("severity schemes (#381)", () => {
  afterEach(reset);

  it("defaults to SEV1–3: labels unchanged, three tiers, sev4 reads as SEV3 and can't be picked", () => {
    reset();
    expect(SEVERITY_LABEL).toEqual({ sev1: "SEV1 · Major", sev2: "SEV2 · Partial", sev3: "SEV3 · Minor", sev4: "SEV3 · Minor" });
    expect(selectableSeverities()).toEqual(["sev1", "sev2", "sev3"]);
    expect(parseSeverity("sev2")).toBe("sev2");
    expect(parseSeverity("SEV1")).toBe("sev1");
    expect(parseSeverity("sev4")).toBeNull();
    expect(parseSeverity("p0")).toBeNull();
    expect(parseSeverity(2)).toBeNull();
  });

  it("P0–P3: relabels everywhere, four tiers, accepts codes and the stored form", () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    expect(SEVERITY_LABEL).toEqual({ sev1: "P0 · Major", sev2: "P1 · Partial", sev3: "P2 · Minor", sev4: "P3 · Low" });
    expect(selectableSeverities()).toEqual(["sev1", "sev2", "sev3", "sev4"]);
    expect(parseSeverity("P0")).toBe("sev1");
    expect(parseSeverity(" p3 ")).toBe("sev4");
    expect(parseSeverity("sev4")).toBe("sev4");
    expect(parseSeverity("P4")).toBeNull();
    expect(severityCode("sev2")).toBe("P1");
  });

  it("P1–P4: the same ranks, shifted labels", () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "p1" });
    expect(parseSeverity("P1")).toBe("sev1");
    expect(parseSeverity("P4")).toBe("sev4");
    expect(parseSeverity("P0")).toBeNull();
    expect(SEVERITY_LABEL.sev2).toBe("P2 · Partial");
  });

  it("a bare number in a two-command mention is a level of the scheme in use (#631)", () => {
    expect(leftOutNotice("set sev to 1 and resolve", "resolve")).toContain("not set to SEV1");
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    expect(leftOutNotice("set severity to 1 and resolve", "resolve")).toContain("not set to P1");
  });

  it("an unknown scheme value falls back to SEV1–3", () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "custom" });
    expect(SEVERITY_LABEL.sev1).toBe("SEV1 · Major");
  });

  it("the two top tiers bring in Engineering; the fourth behaves like the third", () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    expect(["sev1", "sev2", "sev3", "sev4"].map((s) => tierMarker(s as any))).toEqual(["Engineering", "Engineering", "Support", "Support"]);
    expect(responseFor("support", "sev4")).toBe("support_led");
    expect(responseFor("external", "sev2")).toBe("full");
    expect(pickerLabel("sev1")).toBe("P0 · Major · Engineering");
    expect(labelIn("sev", "sev4")).toBe("SEV3 · Minor");
  });

  it("the web view lists every tier with its marker and whether it can be picked", () => {
    const view = severitySchemeView();
    expect(view.scheme).toBe("sev");
    expect(view.tiers.find((t) => t.value === "sev4")).toMatchObject({ selectable: false, code: "SEV3" });
    configureSeverityScheme({ SEVERITY_SCHEME: "p1" });
    expect(severitySchemeView().tiers.map((t) => t.code)).toEqual(["P1", "P2", "P3", "P4"]);
  });

  it("Slack's severity picker shows the scheme's tiers with the Engineering / Support marker", () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    const view = JSON.stringify(severityModalView("INC-1"));
    for (const t of ["P0 · Major · Engineering", "P1 · Partial · Engineering", "P2 · Minor · Support", "P3 · Low · Support"]) {
      expect(view).toContain(t);
    }
    reset();
    expect(JSON.stringify(severityModalView("INC-1"))).not.toContain("sev4");
  });

  it("chat commands understand the scheme's codes, and name its levels when given a wrong one", () => {
    expect(severityInText("make it sev1")).toBe("sev1");
    expect(severityInText("make it p0")).toBeUndefined();
    expect(invalidSeverityLevel("set severity to sev7")).toBe("SEV7");
    expect(invalidSeverityReply("SEV7")).toBe("There's no SEV7. Severity is SEV1, SEV2 or SEV3.");
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    expect(severityInText("this is p0 now")).toBe("sev1");
    expect(severityInText("drop it to p3")).toBe("sev4");
    expect(invalidSeverityLevel("make it P7")).toBe("P7");
    expect(invalidSeverityLevel("make it P2")).toBeNull();
    expect(invalidSeverityReply("P7")).toBe("There's no P7. Severity is P0, P1, P2 or P3.");
  });

  it("MCP takes the scheme's codes and lists them in the tool schemas", async () => {
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    const list = (await dispatchMcp(env as any, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "t")) as any;
    const raise = list.result.tools.find((t: any) => t.name === "raise_incident");
    expect(raise.inputSchema.properties.severity.enum).toEqual(["P0", "P1", "P2", "P3", "sev1", "sev2", "sev3", "sev4"]);
    const ok = (await dispatchMcp(env as any, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_incidents", arguments: { severity: "P3", limit: 1 } } }, "t")) as any;
    expect(ok.result.isError).toBe(false);
    const bad = (await dispatchMcp(env as any, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_incidents", arguments: { severity: "P4" } } }, "t")) as any;
    expect(bad.result.content[0].text).toBe("error: severity must be one of P0, P1, P2, P3, sev1, sev2, sev3, sev4");
    reset();
    const sevList = (await dispatchMcp(env as any, { jsonrpc: "2.0", id: 4, method: "tools/list" }, "t")) as any;
    expect(sevList.result.tools.find((t: any) => t.name === "set_severity").inputSchema.properties.severity.enum).toEqual(["sev1", "sev2", "sev3"]);
  });

  it("the severity column stores a fourth rank and still refuses anything else", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare("DELETE FROM incidents WHERE id IN ('INC-SS4', 'INC-SS5')").run();
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, severity, created_at, last_updated_at) VALUES ('INC-SS4', 'Sev4 row', 'investigating', 'sev4', ?, ?)",
    ).bind(now, now).run();
    const row = await env.DB.prepare("SELECT severity FROM incidents WHERE id = 'INC-SS4'").first<{ severity: string }>();
    expect(row?.severity).toBe("sev4");
    await expect(
      env.DB.prepare(
        "INSERT INTO incidents (id, name, status, severity, created_at, last_updated_at) VALUES ('INC-SS5', 'Bad', 'investigating', 'sev5', ?, ?)",
      ).bind(now, now).run(),
    ).rejects.toThrow();
    await env.DB.prepare("DELETE FROM incidents WHERE id IN ('INC-SS4', 'INC-SS5')").run();
  });
});
