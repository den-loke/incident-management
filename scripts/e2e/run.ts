// Persona-driven real-Slack E2E runner (L1). See docs/E2E.md.
//
//   node scripts/e2e/run.ts                 # all scenarios
//   node scripts/e2e/run.ts --only sev1-lifecycle,slash-update
//   node scripts/e2e/run.ts --purge         # purge drill incidents afterwards
//
// Writes <reportDir>/<runId>.md and .json, and exits 1 if any scenario failed.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.ts";
import { makeCtx, type Scenario, type ScenarioResult } from "./harness.ts";
import { purgeDrills } from "./app.ts";
import { sev1Lifecycle } from "./scenarios/sev1Lifecycle.ts";
import { askTheBot } from "./scenarios/askTheBot.ts";
import { slashUpdate } from "./scenarios/slashUpdate.ts";
import { oncallAlert } from "./scenarios/oncallAlert.ts";
import { severityFlip } from "./scenarios/severityFlip.ts";
import { zendeskToIncident } from "./scenarios/zendeskToIncident.ts";
import { mcpRaise } from "./scenarios/mcpRaise.ts";
import { partnerOutage } from "./scenarios/partnerOutage.ts";
import { maintenance } from "./scenarios/maintenance.ts";

export const SCENARIOS: Scenario[] = [sev1Lifecycle, slashUpdate, askTheBot, severityFlip, oncallAlert, zendeskToIncident, mcpRaise, partnerOutage, maintenance];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function renderReport(runId: string, baseUrl: string, results: ScenarioResult[]): string {
  const passed = results.filter((r) => r.ok).length;
  const lines = [
    `# E2E run ${runId}`,
    "",
    `Target: ${baseUrl}. **${passed} of ${results.length} scenarios passed.**`,
    "",
    "| Scenario | Result | Incidents |",
    "|---|---|---|",
    ...results.map((r) => `| ${r.title} | ${r.ok ? "PASS" : "**FAIL**"} | ${r.incidents.map((i) => i.id).join(", ") || "none"} |`),
    "",
  ];
  for (const r of results) {
    lines.push(`## ${r.id}: ${r.ok ? "PASS" : "FAIL"}`, "");
    for (const s of r.steps) {
      lines.push(`- ${s.ok ? "✓" : "✗"} ${s.name} (${(s.ms / 1000).toFixed(1)}s)${s.detail ? `: ${s.detail}` : ""}`);
    }
    if (r.error && !r.steps.some((s) => !s.ok)) lines.push(`- ✗ ${r.error}`);
    for (const i of r.incidents) lines.push(`- Web: ${baseUrl}/incidents/${i.id}`);
    lines.push("");
  }
  return lines.join("\n");
}

async function main() {
  const cfg = loadConfig();
  const runId = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");
  const only = arg("--only")?.split(",");
  const scenarios = only ? SCENARIOS.filter((s) => only.includes(s.id)) : SCENARIOS;
  const results: ScenarioResult[] = [];

  // Serial on purpose: scenarios share personas and the declare channel.
  for (const scenario of scenarios) {
    const result: ScenarioResult = { id: scenario.id, title: scenario.title, ok: false, steps: [], incidents: [] };
    results.push(result);
    process.stdout.write(`▶ ${scenario.id} … `);
    try {
      const ctx = await makeCtx(cfg, runId, result);
      await scenario.run(ctx);
      result.ok = true;
    } catch (e) {
      result.error = e instanceof Error ? e.message : String(e);
    }
    console.log(result.ok ? "PASS" : `FAIL: ${result.error}`);
  }

  if (process.argv.includes("--purge")) {
    console.log("purge:", JSON.stringify(await purgeDrills(cfg)));
  }

  mkdirSync(cfg.reportDir, { recursive: true });
  const base = path.join(cfg.reportDir, `e2e-${runId}`);
  writeFileSync(`${base}.md`, renderReport(runId, cfg.baseUrl, results));
  writeFileSync(`${base}.json`, JSON.stringify({ runId, baseUrl: cfg.baseUrl, results }, null, 2));
  console.log(`report: ${base}.md`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
