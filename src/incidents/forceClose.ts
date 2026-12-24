// Force close (#557): one person closes an open incident straight away, without
// the two-person resolve. Meant for accidental triggers: something declared by
// mistake, or an alert that wasn't a real incident.
//
// Maintainer decisions on #557:
// - anyone who can act on the incident may force close it;
// - a reason is required: a preset (Accidental trigger / Not a real incident /
//   Duplicate / Other) plus optional text ("Other" needs the text, "Duplicate"
//   the INC-n it repeats: another incident that exists and wasn't itself
//   force closed, #576);
// - only at the lowest severity: a higher one must be lowered first, which
//   leaves its own timeline entry;
// - left out of metrics (insights, reports, history), and the flow warns
//   first, except for a drill, which is out of metrics already;
// - no post-mortem, no undo (declare a new incident if it was real), nothing
//   to Statuspage, the Slack channel is left as is;
// - the channel is told, and the declarer gets a DM if someone else did it.
// Not offered to MCP agents: closing without a second person stays a person's call.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { INCIDENT_SEVERITIES, SEVERITY_LABEL, type IncidentSeverity } from "../status/types";
import { selectableSeverities } from "../status/severityScheme";
import { recordAudit, type AuditSource } from "../audit/log";
import { buildDeclareSlack, commandRequest, stubForIncident } from "./commands";
import { escapeMrkdwn } from "../slack/escape";
import { visibleText } from "./visibleText";

export const FORCE_CLOSE_REASONS = [
  { key: "accidental", label: "Accidental trigger" },
  { key: "not_real", label: "Not a real incident" },
  { key: "duplicate", label: "Duplicate" },
  { key: "other", label: "Other" },
] as const;
export type ForceCloseReason = (typeof FORCE_CLOSE_REASONS)[number]["key"];

/** Shown before a force close (not for a drill, which is out of metrics already). */
export const FORCE_CLOSE_METRICS_WARNING = "This incident will be left out of metrics and reports.";

const NOTE_MAX = 500;

export function reasonLabel(key: string | null | undefined): string {
  return FORCE_CLOSE_REASONS.find((r) => r.key === key)?.label ?? "Other";
}

/** A reason from a key, its label, or a Slack-friendly spelling ("not-real", "dup"). */
export function parseForceCloseReason(v: unknown): ForceCloseReason | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "accidental" || s === "accidental_trigger" || s === "accident") return "accidental";
  if (s === "not_real" || s === "not_a_real_incident" || s === "false_alarm") return "not_real";
  if (s === "duplicate" || s === "dup" || s === "dupe") return "duplicate";
  if (s === "other") return "other";
  return null;
}

/** The lowest severity this workspace can pick; force close is only allowed there. */
export function lowestSeverity(): IncidentSeverity {
  const tiers = selectableSeverities();
  return tiers[tiers.length - 1];
}

/** At (or below, e.g. an unpickable 4th tier) the lowest severity. */
export function isLowestSeverity(sev: IncidentSeverity | null | undefined): boolean {
  const rank = INCIDENT_SEVERITIES.indexOf(sev ?? "sev2");
  return rank >= INCIDENT_SEVERITIES.indexOf(lowestSeverity());
}

export function notLowestMessage(incidentId: string, sev: IncidentSeverity | null | undefined): string {
  return (
    `Force close is only for an incident at the lowest severity (${SEVERITY_LABEL[lowestSeverity()]}). ` +
    `${incidentId} is ${SEVERITY_LABEL[sev ?? "sev2"]}: lower its severity first, then force close it.`
  );
}

/** What's missing for this reason, or null when it's complete. */
export function reasonProblem(reason: ForceCloseReason | null, note: string): string | null {
  if (!reason) return "Pick a reason: Accidental trigger, Not a real incident, Duplicate or Other.";
  if (reason === "other" && !note) return "Say why when the reason is Other.";
  if (reason === "duplicate" && !/\bINC-\d+\b/i.test(note)) return "Say which incident it duplicates, e.g. INC-12.";
  return null;
}

/**
 * The incidents a Duplicate note names that this one can really repeat: they
 * exist, are not this incident, and weren't force closed themselves (that would
 * leave nobody on the problem). A normally resolved one counts. With none,
 * `problem` says why (#576).
 */
async function duplicateTargets(env: Env, incidentId: string, note: string): Promise<{ ids: string[]; problem: string | null }> {
  const named = [...new Set((note.match(/\bINC-\d+\b/gi) ?? []).map((id) => id.toUpperCase()))];
  const rows = await new D1Db(env.DB).all<{ id: string; force_closed_at: string | null }>(
    "SELECT id, force_closed_at FROM incidents WHERE id IN (SELECT value FROM json_each(?))",
    [JSON.stringify(named)],
  );
  const problems: string[] = [];
  const ids = named.filter((id) => {
    const found = rows.find((r) => r.id === id);
    if (id === incidentId) problems.push(`${id} can't be a duplicate of itself.`);
    else if (!found) problems.push(`${id} doesn't exist.`);
    else if (found.force_closed_at) problems.push(`${id} was itself force closed.`);
    else return true;
    return false;
  });
  if (ids.length) return { ids, problem: null };
  return { ids, problem: `${problems.slice(0, 3).join(" ")} Say which other incident it duplicates.` };
}

/** The ephemeral "Force close?" confirm button for `/incident force-close` (#557). */
export const FORCE_CLOSE_CONFIRM_ACTION = "force_close_confirm";

export type ForceClosePrecheck =
  | { ok: true; reason: ForceCloseReason; note: string; drill: boolean; name: string; severity: IncidentSeverity | null; duplicateOf: string[] | null }
  | { ok: false; outcome: Exclude<ForceCloseOutcome, { result: "closed" }> };

/** Everything force close checks before it changes anything. */
export async function forceClosePrecheck(
  env: Env,
  incidentId: string,
  reasonIn: unknown,
  noteIn?: unknown,
): Promise<ForceClosePrecheck> {
  const inc = await new D1Db(env.DB).get<{ name: string; status: string; severity: IncidentSeverity | null; is_drill: number | null }>(
    "SELECT name, status, severity, is_drill FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return { ok: false, outcome: { result: "not_found" } };
  if (inc.status === "resolved") return { ok: false, outcome: { result: "resolved" } };
  const reason = parseForceCloseReason(reasonIn);
  const note = visibleText(typeof noteIn === "string" ? noteIn : "").slice(0, NOTE_MAX);
  const problem = reasonProblem(reason, note);
  if (problem || !reason) return { ok: false, outcome: { result: "invalid", message: problem ?? "Pick a reason." } };
  if (!isLowestSeverity(inc.severity)) {
    return { ok: false, outcome: { result: "not_lowest", message: notLowestMessage(incidentId, inc.severity) } };
  }
  let duplicateOf: string[] | null = null;
  if (reason === "duplicate") {
    const targets = await duplicateTargets(env, incidentId, note);
    if (targets.problem) return { ok: false, outcome: { result: "invalid", message: targets.problem } };
    duplicateOf = targets.ids;
  }
  return { ok: true, reason, note, drill: inc.is_drill === 1, name: inc.name, severity: inc.severity, duplicateOf };
}

/** The confirm prompt's question: what will happen, with the metrics warning unless it's a drill. */
export function forceCloseQuestion(incidentId: string, reason: ForceCloseReason, note: string, drill: boolean): string {
  return (
    `Force close *${incidentId}* without a second person? Reason: ${reasonLabel(reason)}${note ? `: ${escapeMrkdwn(note)}` : ""}.\n` +
    (drill ? "" : `:warning: ${FORCE_CLOSE_METRICS_WARNING} `) +
    "There's no post-mortem, and it can't be undone: if it turns out to be real, declare a new incident."
  );
}

export type ForceCloseOutcome =
  | { result: "closed"; drill: boolean }
  | { result: "not_found" }
  | { result: "resolved" }
  | { result: "not_lowest"; message: string }
  | { result: "invalid"; message: string };

/** Slack user id from an actor ("web:U…", "slack:U…", "U…"), or null. */
function personOf(actor: string): string | null {
  const id = actor.replace(/^(?:web|slack|claude):/, "");
  return /^[UW][A-Z0-9]{2,}$/.test(id) ? id : null;
}

/**
 * Force close an open incident. `by.actor` is the audit actor ("web:U…" or
 * "slack:U…"). Refuses an unknown or resolved incident, a missing reason,
 * an incident above the lowest severity, and a Duplicate that names no other
 * incident it can repeat. Nothing is changed on a refusal.
 */
export async function forceCloseIncident(
  env: Env,
  incidentId: string,
  by: { actor: string; source: AuditSource },
  reasonIn: unknown,
  noteIn?: unknown,
): Promise<ForceCloseOutcome> {
  const db = new D1Db(env.DB);
  const pre = await forceClosePrecheck(env, incidentId, reasonIn, noteIn);
  if (!pre.ok) return pre.outcome;
  const { reason, note } = pre;
  const inc = { name: pre.name, is_drill: pre.drill ? 1 : 0 };

  // Claim it: of two force closes (or a force close and a resolve) racing, one wins.
  const now = new Date().toISOString();
  const { claimForceClose } = await import("./store");
  if (!(await claimForceClose(env, incidentId, { at: now, by: by.actor, reason, note: note || null, severity: pre.severity, duplicateOf: pre.duplicateOf }))) {
    // It was closed meanwhile, its severity was raised, or the incident it repeats was force closed: say which.
    const again = await forceClosePrecheck(env, incidentId, reasonIn, noteIn);
    return again.ok ? { result: "resolved" } : again.outcome;
  }

  const who = personOf(by.actor);
  const whoText = who ? `<@${who}>` : "someone";
  // A pending two-person resolve request is superseded.
  try {
    const { cancelResolveRequest } = await import("./jointResolve");
    await cancelResolveRequest(env, incidentId, { by: who ?? by.actor });
  } catch {
    /* non-fatal */
  }
  const why = `${reasonLabel(reason)}${note ? `: ${escapeMrkdwn(note)}` : ""}`;
  const body = `This incident was force closed by ${whoText}. Reason: ${why}`;
  // Resolve through the Durable Object, which owns the lifecycle: it writes the
  // resolved timeline entry, posts in the channel and stops the summary loop.
  await stubForIncident(env, incidentId).fetch(commandRequest({ cmd: "resolve", body, forced: true }));
  try {
    const { refreshDashboard } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
  } catch {
    /* non-fatal */
  }
  await recordAudit(env, {
    actor: by.actor,
    action: "incident.force_close",
    target_type: "incident",
    target_id: incidentId,
    source: by.source,
    detail: { reason, note: note || null },
  });

  // Tell the declarer when someone else closed their incident.
  try {
    const declare = await db.get<{ actor: string }>(
      "SELECT actor FROM audit_log WHERE action = 'incident.declare' AND target_type = 'incident' AND target_id = ? ORDER BY at LIMIT 1",
      [incidentId],
    );
    const declarer = declare ? personOf(declare.actor) : null;
    if (declarer && declarer !== who) {
      const slack = await buildDeclareSlack(env);
      await slack.postMessage(
        declarer,
        `${whoText} force closed *${incidentId}* (${escapeMrkdwn(inc.name)}), which you declared. Reason: ${why}`,
      );
    }
  } catch {
    /* non-fatal: the channel has the notice */
  }
  return { result: "closed", drill: inc.is_drill === 1 };
}
