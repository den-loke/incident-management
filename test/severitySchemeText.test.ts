import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleSlackCommand } from "../src/slack/commands";
import { dispatchMcp } from "../src/mcp/server";
import { buildDecisionFlow, severityHeadline } from "../src/incidents/decisionFlow";
import { thresholdLabel } from "../src/incidents/reminders";
import { externalNoticeHeading, externalRoutedNote } from "../src/oncall/notifier";
import { responseChangeNotice } from "../src/incidents/severity";
import { declareModalView } from "../src/stakeholders/service";
import {
  configureSeverityScheme,
  fullResponseRequired,
  lowerToSupportLedText,
  schemeText,
  sevCode,
} from "../src/status/severityScheme";
import type { Env } from "../src/env";

// Under a P-scheme no user-facing text may say "SEV1"…"SEV4" (#563): Den saw
// "SEV4 threshold 60 min" in a P0–P3 workspace.
const E = env as unknown as Env;
const SIGNING = "e2e-signing-secret"; // vitest.config.ts
const SEV_LABEL = /\bSEV ?[1-4]\b/; // a label; the stored form ("sev1") is lower-case

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}
async function slash(command: string, text: string): Promise<string> {
  const raw = new URLSearchParams({ command, text, user_id: "USCHEME01", channel_id: "CSCHEME01", trigger_id: "t" }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = "v0=" + (await hmac(SIGNING, `v0:${ts}:${raw}`));
  const ctx = createExecutionContext();
  const res = await handleSlackCommand(
    new Request("https://x/slack/commands", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
      body: raw,
    }),
    E,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return ((await res.json()) as { text?: string }).text ?? "";
}

/** Strings that string-literal stored severities ("sev4") are, not labels. */
function noSevLabel(where: string, text: string): void {
  const m = text.match(SEV_LABEL);
  expect(m ? `${where}: …${text.slice(Math.max(0, (m.index ?? 0) - 40), (m.index ?? 0) + 40)}…` : null).toBeNull();
}

describe("severity wording follows the scheme (#563)", () => {
  beforeAll(() => configureSeverityScheme({ SEVERITY_SCHEME: "p0" }));
  afterAll(() => configureSeverityScheme({}));

  it("the update reminder names the P-code, not SEV4", () => {
    expect(thresholdLabel("sev4", 60 * 60_000)).toBe("P3 threshold 60 min");
    expect(thresholdLabel("sev1", 15 * 60_000)).toMatch(/^P0 threshold/);
  });

  it("refusals, help, notices and guides carry no SEV label", async () => {
    noSevLabel("fullResponseRequired", fullResponseRequired());
    expect(fullResponseRequired()).toBe("P0 and P1 always get a Full response.");
    noSevLabel("lowerToSupportLed", lowerToSupportLedText());
    expect(lowerToSupportLedText()).toContain("P2 or P3");
    noSevLabel("/incident help", await slash("/incident", "help"));
    noSevLabel("/incident route", await slash("/incident", "route"));
    noSevLabel("/drill help", await slash("/drill", "help"));
    noSevLabel("partner notice", externalRoutedNote("sev1") + externalNoticeHeading({ route: "external", source: "partner", severity: "sev2", title: "x" } as never));
    noSevLabel("response change", responseChangeNotice("external", "sev3", "sev1") ?? "");
    noSevLabel("declare modal", JSON.stringify(declareModalView(false)));
    noSevLabel("decision guide", JSON.stringify(buildDecisionFlow()));
    for (const s of ["sev1", "sev2", "sev3", "sev4"] as const) noSevLabel(`headline ${s}`, severityHeadline(s));
    expect(buildDecisionFlow().severity.map((c) => c.label)).toEqual(["P0", "P1", "P2"]);
    expect(sevCode("sev4")).toBe("P3");
    expect(sevCode("critical")).toBe("CRITICAL");
  });

  it("MCP tool descriptions carry no SEV label", async () => {
    const res = (await dispatchMcp(E, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "scheme-test")) as { result: unknown };
    noSevLabel("tools/list", JSON.stringify(res.result));
  });

  it("the SEV scheme is unchanged", () => {
    configureSeverityScheme({});
    try {
      expect(thresholdLabel("sev2", 0)).toMatch(/^SEV2 threshold/);
      expect(fullResponseRequired()).toBe("SEV1 and SEV2 always get a Full response.");
      expect(schemeText("SEV1 or SEV3")).toBe("SEV1 or SEV3");
      expect(buildDecisionFlow().severity.map((c) => c.label)).toEqual(["SEV1", "SEV2", "SEV3"]);
    } finally {
      configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    }
  });
});

// Guard: a stored severity must never be shown by upper-casing it ("sev4" →
// "SEV4"); use sevCode() or SEVERITY_LABEL, which follow the scheme.
const sources = {
  ...(import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
  ...(import.meta.glob("../web/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
};
describe("no stored severity is upper-cased into a label (#563)", () => {
  it("src/ and web/src/ use sevCode, not .toUpperCase(), on severities", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    const hits = Object.entries(sources).flatMap(([p, text]) =>
      text
        .split("\n")
        .map((line, i) => ({ line, at: `${p}:${i + 1}` }))
        .filter(({ line }) => /sev(erity)?\??\)?\.toUpperCase\(\)/i.test(line))
        .map(({ at }) => at),
    );
    expect(hits).toEqual([]);
  });
});
