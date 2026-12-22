// Severity schemes (#381): preset scales a workspace can show its severities
// in. Stored values are always the ranks sev1..sev4 (worst first); a scheme
// only changes the labels and which tiers can be picked. Behaviour follows the
// rank: sev1/sev2 always bring in Engineering (a Full response, #366), sev3
// and sev4 follow the route. Switching scheme never rewrites stored incidents.
//
// One scheme per deployment, chosen by the SEVERITY_SCHEME var (no settings
// screen): "sev" (SEV1–3, the default), "p0" (P0–P3) or "p1" (P1–P4).

import { INCIDENT_SEVERITIES, SEVERITY_LABEL, needsFullResponse, type IncidentSeverity } from "./types";

export const SEVERITY_SCHEMES = ["sev", "p0", "p1"] as const;
export type SeverityScheme = (typeof SEVERITY_SCHEMES)[number];

interface SchemeDef {
  /** Short code per rank, e.g. "P0". */
  code: Record<IncidentSeverity, string>;
  /** Ranks people can pick, worst first. */
  selectable: readonly IncidentSeverity[];
  /** Human name of the scale. */
  name: string;
}

const IMPACT: Record<IncidentSeverity, string> = { sev1: "Major", sev2: "Partial", sev3: "Minor", sev4: "Low" };

export const SCHEMES: Record<SeverityScheme, SchemeDef> = {
  sev: {
    name: "SEV1–3",
    code: { sev1: "SEV1", sev2: "SEV2", sev3: "SEV3", sev4: "SEV3" },
    selectable: ["sev1", "sev2", "sev3"],
  },
  p0: {
    name: "P0–P3",
    code: { sev1: "P0", sev2: "P1", sev3: "P2", sev4: "P3" },
    selectable: INCIDENT_SEVERITIES,
  },
  p1: {
    name: "P1–P4",
    code: { sev1: "P1", sev2: "P2", sev3: "P3", sev4: "P4" },
    selectable: INCIDENT_SEVERITIES,
  },
};

let current: SeverityScheme = "sev";

export function isSeverityScheme(v: unknown): v is SeverityScheme {
  return typeof v === "string" && (SEVERITY_SCHEMES as readonly string[]).includes(v);
}

/** The scheme in force for this deployment. */
export function severityScheme(): SeverityScheme {
  return current;
}

/** Short code for a stored rank in the current scheme, e.g. "P0" or "SEV1". */
export function severityCode(sev: IncidentSeverity): string {
  return SCHEMES[current].code[sev];
}

/** The label in a given scheme, e.g. "P0 · Major" (the SEV scheme keeps "SEV3 · Minor" for sev4). */
export function labelIn(scheme: SeverityScheme, sev: IncidentSeverity): string {
  const rank = scheme === "sev" && sev === "sev4" ? "sev3" : sev;
  return `${SCHEMES[scheme].code[sev]} · ${IMPACT[rank]}`;
}

/** Ranks that can be picked in the current scheme, worst first. */
export function selectableSeverities(): readonly IncidentSeverity[] {
  return SCHEMES[current].selectable;
}

/** "Engineering" when picking this tier brings Engineering in automatically, else "Support". */
export function tierMarker(sev: IncidentSeverity): "Engineering" | "Support" {
  return needsFullResponse(sev) ? "Engineering" : "Support";
}

/** A picker option label: "P0 · Major · Engineering". */
export function pickerLabel(sev: IncidentSeverity): string {
  return `${SEVERITY_LABEL[sev]} · ${tierMarker(sev)}`;
}

/**
 * Parse a severity from people or agents: the stored form (sev1..sev4) or the
 * current scheme's code ("P0", "p1", "SEV2"), case-insensitive. Returns null
 * for anything else, or for a rank the current scheme can't pick.
 */
export function parseSeverity(v: unknown): IncidentSeverity | null {
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase();
  const stored = (INCIDENT_SEVERITIES as readonly string[]).includes(t) ? (t as IncidentSeverity) : null;
  const byCode = selectableSeverities().find((s) => SCHEMES[current].code[s].toLowerCase() === t) ?? null;
  const sev = byCode ?? stored;
  return sev && selectableSeverities().includes(sev) ? sev : null;
}

/**
 * Set the scheme from the deployment's SEVERITY_SCHEME var and relabel
 * SEVERITY_LABEL in place. Called at each Worker entry point; cheap and
 * idempotent. Unknown or unset values mean the SEV1–3 scheme.
 */
export function configureSeverityScheme(env: { SEVERITY_SCHEME?: string }): void {
  const next: SeverityScheme = isSeverityScheme(env.SEVERITY_SCHEME) ? env.SEVERITY_SCHEME : "sev";
  current = next;
  for (const s of INCIDENT_SEVERITIES) SEVERITY_LABEL[s] = labelIn(next, s);
}

/** What the web app needs to render the current scheme. */
export function severitySchemeView() {
  return {
    scheme: current,
    name: SCHEMES[current].name,
    tiers: INCIDENT_SEVERITIES.map((s) => ({
      value: s,
      code: severityCode(s),
      label: SEVERITY_LABEL[s],
      marker: tierMarker(s),
      selectable: selectableSeverities().includes(s),
    })),
  };
}

// --- Scheme-aware wording (#564): no "SEV1" in a P0–P3 workspace -----------

/** A stored severity (`sev1`…`sev4`) as the scheme's code ("P0"); any other value upper-cased. */
export function sevCode(v: string | null | undefined): string {
  if (!v) return "";
  return (INCIDENT_SEVERITIES as readonly string[]).includes(v) ? severityCode(v as IncidentSeverity) : v.toUpperCase();
}

/**
 * Rewrite stored-rank labels in fixed wording ("SEV1", "SEV2/SEV3") to the
 * active scheme's codes ("P0", "P1/P2"). For text written once, in SEV terms,
 * that a P-scheme workspace must still read in its own terms.
 */
export function schemeText(text: string): string {
  if (current === "sev") return text;
  return text.replace(/\bSEV([1-4])\b/g, (_m, n: string) => severityCode(`sev${n}` as IncidentSeverity));
}

/** The tiers that always get a Full response, e.g. "SEV1 and SEV2" or "P0 and P1". */
export function topTiersText(): string {
  return selectableSeverities().filter((s) => needsFullResponse(s)).map(severityCode).join(" and ");
}

/** The tiers where Support-led is allowed, e.g. "SEV3" or "P2 or P3". */
export function lowTiersText(): string {
  return selectableSeverities().filter((s) => !needsFullResponse(s)).map(severityCode).join(" or ");
}

/** "SEV1 and SEV2 always get a Full response.", in the active scheme's codes. */
export function fullResponseRequired(): string {
  return `${topTiersText()} always get a Full response.`;
}

/** Why a Support-led route was refused, and what to do instead. */
export function lowerToSupportLedText(): string {
  return `${fullResponseRequired()} Lower the severity to ${lowTiersText()} first if this really needs no Engineering.`;
}
