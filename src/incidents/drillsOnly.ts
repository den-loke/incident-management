// Drills-only mode (#547): a deploy flag that makes a whole install practice
// only. Real incidents are refused at the one place every door opens them
// (declareIncident), inbound alerts are refused, the partner poll is skipped,
// and Slack offers `/drill` instead of `/incident`. Off by default.
//
// Kept free of imports so every entry point (Slack, web, MCP, cron, webhooks)
// can ask without pulling in the incident engine.

/** True when the deploy runs drills only (`DRILLS_ONLY` = true/1/yes/on). */
export function isDrillsOnly(env: { DRILLS_ONLY?: string }): boolean {
  return /^(?:1|true|yes|on)$/i.test((env.DRILLS_ONLY ?? "").trim());
}

/** What every refused real declare is told, whichever door it came through. */
export const DRILLS_ONLY_REFUSAL =
  "This workspace is set up for drills only. Start a drill with `/drill <title>`.";

/** The standing notice on the Home tab, the declare modal and `/drill help`. */
export const DRILLS_ONLY_NOTICE =
  ":test_tube: *Drill mode:* nothing here is real. This workspace runs drills only.";

/** Thrown by declareIncident for a real (non-drill) declare in drills-only mode. */
export class DrillsOnlyError extends Error {
  constructor() {
    super(DRILLS_ONLY_REFUSAL);
    this.name = "DrillsOnlyError";
  }
}

/**
 * Point command hints at `/drill` in drills-only mode: `/incident drill page`
 * → `/drill page`, `/incident drill <title>` → `/drill <title>`, any other
 * `/incident <sub>` → `/drill <sub>`. Unchanged when the mode is off.
 */
export function slashText(env: { DRILLS_ONLY?: string }, text: string): string {
  if (!isDrillsOnly(env)) return text;
  return text.replace(/\/incident drill\b/g, "/drill").replace(/\/incident\b/g, "/drill");
}
