// Severity definitions (#383): what each severity tier means for this team,
// shown wherever people pick a severity (Slack declare and severity modals,
// the web pickers, MCP tool descriptions) so everyone uses the same yardstick.
//
// One of the few optional settings (NORTH_STAR invariant 1): every tier has a
// built-in default, so the tool works with nobody visiting the settings page.
// A definition is stored per rank (sev1..sev4), not per scheme label, so it
// keeps its meaning if the deployment switches scheme (#381). Changing one
// never touches existing incidents.
//
// Pickers are built synchronously (Slack modal views, MCP schemas), so the
// saved definitions are cached in the isolate and refreshed from D1 at the
// Worker's entry points at most every CACHE_MS. A save updates this isolate's
// cache at once; other isolates catch up within CACHE_MS.

import type { Env } from "../env";
import { visibleText } from "../incidents/visibleText";
import { INCIDENT_SEVERITIES, isIncidentSeverity, needsFullResponse, SEVERITY_LABEL, type IncidentSeverity } from "./types";
import { pickerLabel, selectableSeverities, severityCode, tierMarker } from "./severityScheme";

/** Slack caps a select option's description at 75 characters. */
export const SHORT_MAX = 75;
export const FULL_MAX = 500;
const CACHE_MS = 30_000;

export interface SeverityDefinition {
  short: string;
  full: string;
}

/**
 * Built-in definitions per rank. Worded without the tier's code (SEV1 / P0)
 * so they read right in every scheme. sev4 only shows in the P schemes.
 */
export const DEFAULT_DEFINITIONS: Record<IncidentSeverity, SeverityDefinition> = {
  sev1: {
    short: "Many orgs, or a Tier-1 org, can't transact.",
    full:
      "Many customers across many orgs, or a single Tier-1 org, cannot transact (log in, pay): the core revenue path " +
      "(checkout, payments, login) is down at scale. Engineering and Support both lead. Not this tier when only a " +
      "handful of customers or a single mid-tier org is affected.",
  },
  sev2: {
    short: "Degraded, or several orgs or one mid-tier org can't transact.",
    full:
      "Transacting is significantly degraded (slow or intermittent), or a moderate number of customers across several " +
      "orgs, or a single mid-tier org, cannot transact. Engineering and Support both lead. A full, wide outage is the " +
      "tier above; no transaction impact with a workaround is a tier below.",
  },
  sev3: {
    short: "No transaction impact, or a workaround exists.",
    full:
      "No customer transaction impact, and a workaround exists: a cosmetic, internal-only or single-user problem. " +
      "Support leads a partner or minor incident; Engineering joins on a Full response. The catch-all when nothing " +
      "above fits.",
  },
  sev4: {
    short: "Cosmetic or internal-only, no customer impact.",
    full:
      "Low impact: cosmetic, internal-only or single-user problems with no customer impact. Tracked and reported like " +
      "any incident; Support leads unless Engineering is needed.",
  },
};

interface Saved extends SeverityDefinition {
  updated_by: string;
  updated_at: string;
}

let saved: Partial<Record<IncidentSeverity, Saved>> = {};
let loadedAt = 0;

/** The definition in force for a rank: the saved one, else the built-in default. */
export function severityDefinition(sev: IncidentSeverity): SeverityDefinition {
  const s = saved[sev];
  return s ? { short: s.short, full: s.full } : DEFAULT_DEFINITIONS[sev];
}

/**
 * Reload the saved definitions from D1 when the cache is older than CACHE_MS
 * (or `force`). Never throws: on a DB error the last known (or default)
 * definitions stay, because a picker must still open.
 */
export async function refreshSeverityDefinitions(env: Pick<Env, "DB">, force = false): Promise<void> {
  if (!force && Date.now() - loadedAt < CACHE_MS) return;
  try {
    const r = await env.DB.prepare(
      "SELECT severity, short_text, full_text, updated_by, updated_at FROM severity_definitions",
    ).all<{ severity: string; short_text: string; full_text: string; updated_by: string; updated_at: string }>();
    const next: Partial<Record<IncidentSeverity, Saved>> = {};
    for (const row of r.results ?? []) {
      if (!isIncidentSeverity(row.severity)) continue;
      next[row.severity] = { short: row.short_text, full: row.full_text, updated_by: row.updated_by, updated_at: row.updated_at };
    }
    saved = next;
    loadedAt = Date.now();
  } catch {
    /* keep what we have */
  }
}

/** Forget the cache (tests). */
export function __resetSeverityDefinitionsCache(): void {
  saved = {};
  loadedAt = 0;
}

export interface DefinitionEdit {
  severity: IncidentSeverity;
  short: string;
  full: string;
}

/**
 * Validate a PUT body: `{ definitions: [{ severity, short, full }] }`. Short is
 * one line (whitespace collapsed), 1..SHORT_MAX chars; full is 1..FULL_MAX.
 * Only tiers the current scheme can pick are accepted. Returns an error code
 * for the first problem.
 */
export function parseDefinitionEdits(body: unknown): { edits: DefinitionEdit[] } | { error: string } {
  const list = (body as { definitions?: unknown } | null)?.definitions;
  if (!Array.isArray(list) || list.length === 0) return { error: "definitions_required" };
  if (list.length > INCIDENT_SEVERITIES.length) return { error: "too_many_definitions" };
  const edits: DefinitionEdit[] = [];
  for (const item of list) {
    const o = item as { severity?: unknown; short?: unknown; full?: unknown } | null;
    if (!o || !isIncidentSeverity(o.severity) || !selectableSeverities().includes(o.severity)) {
      return { error: "invalid_severity" };
    }
    if (edits.some((e) => e.severity === o.severity)) return { error: "duplicate_severity" };
    if (typeof o.short !== "string" || typeof o.full !== "string") return { error: "short_and_full_required" };
    // Zero-width characters alone are not a definition (#513).
    const short = visibleText(o.short.replace(/\s+/g, " "));
    const full = visibleText(o.full.replace(/\r\n?/g, "\n"));
    if (!short || !full) return { error: "short_and_full_required" };
    if (short.length > SHORT_MAX) return { error: "short_too_long" };
    if (full.length > FULL_MAX) return { error: "full_too_long" };
    edits.push({ severity: o.severity, short, full });
  }
  return { edits };
}

/**
 * Save definitions and refresh this isolate's cache. Returns the edits that
 * changed something (an unchanged tier is skipped, so it isn't audited).
 */
export async function saveSeverityDefinitions(
  env: Pick<Env, "DB">,
  edits: DefinitionEdit[],
  actor: string,
): Promise<Array<DefinitionEdit & { before: SeverityDefinition }>> {
  await refreshSeverityDefinitions(env, true);
  const now = new Date().toISOString();
  const changed: Array<DefinitionEdit & { before: SeverityDefinition }> = [];
  for (const e of edits) {
    const before = severityDefinition(e.severity);
    if (before.short === e.short && before.full === e.full) continue;
    await env.DB.prepare(
      `INSERT INTO severity_definitions (severity, short_text, full_text, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(severity) DO UPDATE SET short_text = excluded.short_text, full_text = excluded.full_text,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
      .bind(e.severity, e.short, e.full, actor, now)
      .run();
    changed.push({ ...e, before });
  }
  await refreshSeverityDefinitions(env, true);
  return changed;
}

/** The settings page's view: each tier the scheme can pick, with its definition and default. */
export function severityDefinitionsView() {
  return {
    short_max: SHORT_MAX,
    full_max: FULL_MAX,
    tiers: selectableSeverities().map((sev) => {
      const s = saved[sev];
      return {
        value: sev,
        code: severityCode(sev),
        label: SEVERITY_LABEL[sev],
        marker: tierMarker(sev),
        short: s?.short ?? DEFAULT_DEFINITIONS[sev].short,
        full: s?.full ?? DEFAULT_DEFINITIONS[sev].full,
        default_short: DEFAULT_DEFINITIONS[sev].short,
        default_full: DEFAULT_DEFINITIONS[sev].full,
        customized: Boolean(s),
        updated_by: s?.updated_by ?? null,
        updated_at: s?.updated_at ?? null,
      };
    }),
  };
}

/**
 * One line per pickable tier, worst first, for MCP tool descriptions:
 * "P0 = Major (Engineering): <full definition>".
 */
export function definitionsForAgents(): string {
  return selectableSeverities()
    .map((s) => `${severityCode(s)} = ${SEVERITY_LABEL[s].split(" · ")[1]} (${tierMarker(s)}): ${severityDefinition(s).full}`)
    .join(" ");
}

/** When to move a tier up (to the one above), per rank. Worded without codes. */
const UP_WHEN: Partial<Record<IncidentSeverity, string>> = {
  sev2: "it's a wide outage, or a Tier-1 org can't transact",
  sev3: "customers can't transact",
  sev4: "customers notice",
};
/** When to move a tier down (to the one below), per rank. */
const DOWN_WHEN: Partial<Record<IncidentSeverity, string>> = {
  sev1: "only a few orgs, or one mid-tier org, can't transact",
  sev2: "nobody is blocked from transacting and there's a workaround",
  sev3: "it's cosmetic or internal-only",
};

/**
 * One or two lines for the tier picked in the declare modal (#582): who
 * leads, and when to go a level up or down, in the scheme's codes.
 */
export function severityGuide(sev: IncidentSeverity): string {
  const tiers = selectableSeverities();
  const i = tiers.indexOf(sev);
  const above = i > 0 ? tiers[i - 1] : undefined;
  const below = i >= 0 && i < tiers.length - 1 ? tiers[i + 1] : undefined;
  const lead = needsFullResponse(sev)
    ? "Engineering and Support both lead."
    : "Support leads; Engineering joins on a Full response.";
  const moves = [
    above && UP_WHEN[sev] ? `Up to ${severityCode(above)} if ${UP_WHEN[sev]}.` : "",
    below && DOWN_WHEN[sev] ? `Down to ${severityCode(below)} if ${DOWN_WHEN[sev]}.` : "",
  ].filter(Boolean);
  return `*${SEVERITY_LABEL[sev]}:* ${lead}${moves.length ? `\n${moves.join(" ")}` : ""}`;
}

/** A Slack radio option per pickable tier (the declare modal, #582): label plus the short definition. */
export function slackSeverityRadioOption(sev: IncidentSeverity) {
  return {
    text: { type: "plain_text", text: pickerLabel(sev).slice(0, SHORT_MAX) },
    description: { type: "plain_text", text: severityDefinition(sev).short.slice(0, SHORT_MAX) },
    value: sev,
  };
}

/**
 * The severity picker shared by the declare and Change severity modals (#583,
 * #612): radio buttons (one short line each), then one or two lines for the
 * selected tier only. dispatch_action sends a block action on each pick so the
 * modal can be rebuilt with that tier's guide (views.update). With nothing
 * selected there is no initial option (the input stays required) and the guide
 * says to pick one.
 */
export function slackSeverityPicker(opts: {
  blockId: string;
  actionId: string;
  guideBlockId: string;
  selected?: IncidentSeverity | null;
  label?: string;
}): unknown[] {
  const tiers = selectableSeverities();
  const sel = opts.selected && tiers.includes(opts.selected) ? opts.selected : null;
  return [
    {
      type: "input",
      block_id: opts.blockId,
      dispatch_action: true,
      label: { type: "plain_text", text: opts.label ?? "Severity" },
      element: {
        type: "radio_buttons",
        action_id: opts.actionId,
        // initial_option must match an option exactly, description included.
        ...(sel ? { initial_option: slackSeverityRadioOption(sel) } : {}),
        options: tiers.map(slackSeverityRadioOption),
      },
    },
    {
      type: "context",
      block_id: opts.guideBlockId,
      elements: [{ type: "mrkdwn", text: sel ? severityGuide(sel) : "Pick a severity to see who leads and when to move it." }],
    },
  ];
}
