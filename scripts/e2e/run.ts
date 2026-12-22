// Persona-driven real-Slack E2E runner (L1). See docs/E2E.md.
//
//   node scripts/e2e/run.ts                 # all scenarios
//   node scripts/e2e/run.ts --only sev1-lifecycle,slash-update
//   node scripts/e2e/run.ts --purge         # purge unkept/expired drills afterwards, failed ones too
//   node scripts/e2e/run.ts --keep          # keep this run's incidents (by default a passing
//                                           # scenario's incidents are purged when the run ends)
//   node scripts/e2e/run.ts --purge-before  # purge earlier unkept/expired drills first (nightly)
//   node scripts/e2e/run.ts --retry         # retry a failure once; a pass on retry is "flaky"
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
import { appHome } from "./scenarios/appHome.ts";

export const SCENARIOS: Scenario[] = [sev1Lifecycle, slashUpdate, askTheBot, severityFlip, oncallAlert, zendeskToIncident, mcpRaise, partnerOutage, maintenance, appHome];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function verdict(r: ScenarioResult): string {
  return r.ok ? (r.flaky ? "PASS (flaky)" : "PASS") : "FAIL";
}

function slackLink(teamId: string, channel: string | null): string {
  return channel && teamId ? ` · Slack: https://app.slack.com/client/${teamId}/${channel}` : "";
}

function renderReport(runId: string, baseUrl: string, teamId: string, results: ScenarioResult[]): string {
  const passed = results.filter((r) => r.ok).length;
  const lines = [
    `# E2E run ${runId}`,
    "",
    `Target: ${baseUrl}. **${passed} of ${results.length} scenarios passed.**`,
    "",
    "| Scenario | Result | Incidents |",
    "|---|---|---|",
    ...results.map((r) => `| ${r.title} | ${r.ok ? verdict(r) : "**FAIL**"} | ${r.incidents.map((i) => i.id).join(", ") || "none"} |`),
    "",
  ];
  for (const r of results) {
    lines.push(`## ${r.id}: ${verdict(r)}`, "");
    if (r.first_error) lines.push(`- First attempt failed: ${r.first_error}`, "- Retry:");
    for (const s of r.steps) {
      lines.push(`- ${s.ok ? "✓" : "✗"} ${s.name} (${(s.ms / 1000).toFixed(1)}s)${s.detail ? `: ${s.detail}` : ""}`);
    }
    if (r.error && !r.steps.some((s) => !s.ok)) lines.push(`- ✗ ${r.error}`);
    for (const i of r.incidents) lines.push(`- ${i.id} web: ${baseUrl}/incidents/${i.id}${slackLink(teamId, i.channel)}`);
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

  const retry = process.argv.includes("--retry");
  if (process.argv.includes("--purge-before")) {
    console.log("purge (before):", JSON.stringify(await purgeDrills(cfg)));
  }
  let teamId = "";

  // `attemptRunId` names everything the scenario creates. A retry gets its own, so
  // it isn't answered by the duplicate-declare guard (or an alert/ticket dedup key)
  // from the first attempt, which would hide the real failure.
  const attempt = async (scenario: Scenario, attemptRunId = runId): Promise<ScenarioResult> => {
    const result: ScenarioResult = { id: scenario.id, title: scenario.title, ok: false, steps: [], incidents: [] };
    try {
      const ctx = await makeCtx(cfg, attemptRunId, result);
      teamId = ctx.teamId;
      await scenario.run(ctx);
      result.ok = true;
    } catch (e) {
      result.error = e instanceof Error ? e.message : String(e);
    }
    return result;
  };

  // Serial on purpose: scenarios share personas and the declare channel.
  for (const scenario of scenarios) {
    process.stdout.write(`▶ ${scenario.id} … `);
    let result = await attempt(scenario);
    if (!result.ok && retry) {
      process.stdout.write(`failed (${result.error}), retrying … `);
      const first = result;
      result = await attempt(scenario, `${runId}-r2`);
      result.incidents = [...first.incidents, ...result.incidents];
      result.first_error = first.error;
      if (result.ok) result.flaky = true;
    }
    results.push(result);
    console.log(result.ok ? verdict(result) : `FAIL: ${result.error}`);
  }

  // Clean up after ourselves: a passing scenario's drills (and their Slack
  // channels) go now. A failing scenario's stay for whoever reads the report;
  // the next nightly run's --purge-before clears them unless retained via keepDrills.
  // --keep skips this explicit-id cleanup; persistent keeps also need keepDrills.
  if (process.argv.includes("--purge")) {
    console.log("purge:", JSON.stringify(await purgeDrills(cfg)));
  } else if (!process.argv.includes("--keep")) {
    const ids = results.filter((r) => r.ok).flatMap((r) => r.incidents.map((i) => i.id));
    if (ids.length) {
      try {
        console.log("cleanup:", JSON.stringify(await purgeDrills(cfg, ids)));
      } catch (e) {
        console.log(`cleanup failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  mkdirSync(cfg.reportDir, { recursive: true });
  const base = path.join(cfg.reportDir, `e2e-${runId}`);
  writeFileSync(`${base}.md`, renderReport(runId, cfg.baseUrl, teamId, results));
  writeFileSync(`${base}.json`, JSON.stringify({ runId, baseUrl: cfg.baseUrl, teamId, retried: retry, results }, null, 2));
  console.log(`report: ${base}.md`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
