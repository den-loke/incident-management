// Incident channel names (#618). One pattern per deployment, set with the
// CHANNEL_NAME_PATTERN var; unset keeps today's names ("inc-42").
//
// Placeholders:
//   {number} — the incident number ("42" for INC-42)
//   {date}   — the UTC date it was raised, yyyy-mm-dd ("2026-12-24")
// Everything else is fixed text, e.g. "eng-incident-{date}-{number}" gives
// "eng-incident-2026-12-24-42". Slack names are lowercase letters, digits,
// hyphens and underscores, at most 80 characters. A drill always ends in
// "-drill", whatever the pattern, so nobody mistakes it for a real incident.
// If a name is taken (a pattern without {number}), "-2", "-3"… is added.

export const DEFAULT_CHANNEL_NAME_PATTERN = "inc-{number}";
const SLACK_MAX = 80;
/** Room kept for "-drill" and a "-NN" suffix. */
const RESERVED = "-drill".length + 3;

/**
 * Why a pattern is refused, or null when it's usable: lowercase letters,
 * digits, "-" and "_" plus the placeholders, at least one placeholder, and
 * short enough to leave room for "-drill" and a suffix.
 */
export function channelPatternProblem(pattern: string): string | null {
  const bare = pattern.replace(/\{(number|date)\}/g, "");
  if (/[{}]/.test(bare)) return "unknown placeholder: use {number} and {date}";
  if (!/^[a-z0-9_-]*$/.test(bare)) return "only lowercase letters, digits, - and _ besides the placeholders";
  if (!/\{(number|date)\}/.test(pattern)) return "include {number} or {date}";
  const longest = pattern.replace("{number}", "9999999").replace("{date}", "2026-12-24");
  if (longest.length > SLACK_MAX - RESERVED) return `too long: names must leave room for "-drill" within Slack's ${SLACK_MAX} characters`;
  return null;
}

/** The pattern in force: CHANNEL_NAME_PATTERN when usable, else the default (a bad one is logged). */
export function channelNamePattern(env: { CHANNEL_NAME_PATTERN?: string }): string {
  const p = (env.CHANNEL_NAME_PATTERN ?? "").trim().toLowerCase();
  if (!p) return DEFAULT_CHANNEL_NAME_PATTERN;
  const problem = channelPatternProblem(p);
  if (problem) {
    console.log(`[channels] CHANNEL_NAME_PATTERN ignored (${problem}); using ${DEFAULT_CHANNEL_NAME_PATTERN}`);
    return DEFAULT_CHANNEL_NAME_PATTERN;
  }
  return p;
}

/** The channel name for an incident: the pattern filled in, then "-drill" for a drill. */
export function channelName(
  env: { CHANNEL_NAME_PATTERN?: string },
  incidentId: string,
  raisedAt: string,
  drill = false,
): string {
  const number = incidentId.replace(/^inc[_-]/i, "").replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  const date = new Date(raisedAt).toISOString().slice(0, 10);
  const base = channelNamePattern(env)
    .replaceAll("{number}", number)
    .replaceAll("{date}", date)
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, SLACK_MAX - RESERVED);
  return base + (drill ? "-drill" : "");
}

/** The name to try after `name` was taken: "-2", then "-3"… before any "-drill". */
export function nextChannelName(name: string, attempt: number): string {
  const drill = name.endsWith("-drill");
  const base = drill ? name.slice(0, -"-drill".length) : name;
  return `${base}-${attempt + 1}${drill ? "-drill" : ""}`;
}
