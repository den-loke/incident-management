/// <reference types="@cloudflare/workers-types" />
// Drill incidents: practice runs and E2E scenarios that go through the real
// engine but must not pollute analytics.
//
// An incident is a drill when it was declared through the practice API, or when
// its name starts with "[E2E]" or "[DRILL]" (so persona-driven runs through real
// Slack, which can't set a flag, are still tagged). Drills are excluded from
// insights, reporting, history and follow-ups, and `purgeDrills` removes them
// (test env only, via the practice API).
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { deleteDrillStatement, keepDrillUntil, markIncidentDrill } from "./store";
import { unlinkAlertsStatement } from "../oncall/alertStore";
import type { SlackClient } from "../clients/slack";
import { visibleText } from "./visibleText";

// Leading whitespace and zero-width characters (U+200B and friends, see
// visibleText) are ignored, so a title that reads "[E2E] …" is always a drill (#486).
const LEAD = "^[\\s\\u200B\\u200C\\u200D\\u2060\\u180E\\uFEFF]*";
const DRILL_PREFIX = new RegExp(`${LEAD}\\[(e2e|drill|test)\\]`, "i");
const DRILL_MODE_PREFIX = new RegExp(`${LEAD}\\[drill\\]`, "i");

/** True when a declared name marks the incident as a drill. */
export function isDrillName(name: string): boolean {
  return DRILL_PREFIX.test(name);
}

/**
 * True when a title is nothing but drill tags ("[E2E]", "[DRILL] [TEST]"): the
 * tag marks a drill, it isn't a title, so it counts as no title at all (#347).
 */
export function isBareDrillTag(name: string): boolean {
  let rest = visibleText(name);
  if (!DRILL_PREFIX.test(rest)) return false;
  while (DRILL_PREFIX.test(rest)) rest = visibleText(rest.replace(DRILL_PREFIX, ""));
  return rest === "";
}

/**
 * Longest incident title any door accepts: web, MCP, the practice API and
 * Slack (`@bot declare`, `/incident declare`, `/incident drill`, the declare
 * modal) all follow this one rule (#348).
 */
export const INCIDENT_NAME_MAX = 200;

/** Reply for a Slack declare whose title is over {@link INCIDENT_NAME_MAX}: says how long it is, and that nothing was declared. */
export function titleTooLongText(length: number): string {
  return `That title is ${length} characters; keep it to ${INCIDENT_NAME_MAX} or fewer and put the details in an update once the channel is open. Nothing was declared.`;
}

/** A drill someone started on purpose ("[DRILL] …"), as opposed to an E2E or practice-API run. */
export function isDrillModeName(name: string): boolean {
  return DRILL_MODE_PREFIX.test(name);
}

/** The name a drill is declared under: "[DRILL] <title>", unless it already carries a drill tag. */
export function drillName(title: string): string {
  return isDrillName(title) ? visibleText(title) : `[DRILL] ${visibleText(title)}`;
}

/** True when the incident is a drill. Unknown ids are not drills. */
export async function isDrillIncident(env: Env, incidentId: string): Promise<boolean> {
  const row = await new D1Db(env.DB).get<{ is_drill: number | null }>("SELECT is_drill FROM incidents WHERE id = ?", [incidentId]);
  return row?.is_drill === 1;
}

/**
 * Invite the Drill Stakeholders team to a drill's channel, in place of the
 * real stakeholders (#317). Best-effort, like the real invite.
 */
export async function inviteDrillStakeholders(slack: SlackClient, env: Env, channelId: string): Promise<void> {
  const { drillTeamMembers } = await import("../teams/drill");
  const users = await drillTeamMembers(env, "stakeholders");
  if (users.length > 0) await slack.inviteToChannel(channelId, users);
}

export const DRILL_BANNER =
  ":test_tube: *This is a drill.* Nothing here is a real incident. Only the drill teams are invited or paged, " +
  "the real on-call is left alone, and nothing is sent to Statuspage or Jira. " +
  "To page the drill on-call, run `/incident drill page` in this channel.";

/** Flag an incident as a drill. Idempotent. */
export async function markDrill(env: Env, incidentId: string): Promise<void> {
  await markIncidentDrill(env, incidentId);
}

export interface KeepResult {
  kept: number;
  keep_until: string;
  unknown_ids: string[];
  non_drill_ids: string[];
}

/** Retain only drill incidents, resetting expiry from the request time in UTC. */
export async function keepDrills(env: Env, ids: string[], days = 7): Promise<KeepResult> {
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new RangeError("days must be an integer from 1 to 30");
  const keep_until = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  const db = new D1Db(env.DB);
  const result: KeepResult = { kept: 0, keep_until, unknown_ids: [], non_drill_ids: [] };
  for (const id of new Set(ids)) {
    const row = await db.get<{ is_drill: number }>("SELECT is_drill FROM incidents WHERE id = ?", [id]);
    if (!row) result.unknown_ids.push(id);
    else if (row.is_drill !== 1) result.non_drill_ids.push(id);
    else {
      result.kept += await keepDrillUntil(env, id, keep_until);
    }
  }
  return result;
}

/** Tables keyed by incident_id, deleted before the incident row itself. */
const CHILD_TABLES = [
  "incident_updates",
  "incident_messages",
  "incident_catch_ups",
  "incident_roles",
  "incident_resolution_requests",
  "incident_suggestions",
  "incident_suggestion_hints",
  "incident_external_links",
  "incident_channels",
  "incident_lead_pages",
  "incident_facts", // #600
] as const;

export interface PurgeResult {
  incidents: number;
  channels_archived: number;
  channels_failed: number;
}

/**
 * Archive eligible drills' Slack channels (best-effort) and delete their rows.
 * Purge-all skips future keeps; explicit ids override retention for early cleanup.
 * Real incidents are never touched: every delete is scoped to drill ids.
 */
export async function purgeDrills(env: Env, slack: SlackClient, onlyIds?: string[]): Promise<PurgeResult> {
  const db = new D1Db(env.DB);
  const all = await db.all<{ id: string }>(
    `SELECT id FROM incidents WHERE is_drill = 1${onlyIds ? "" : " AND (keep_until IS NULL OR keep_until <= ?)"}`,
    onlyIds ? [] : [new Date(Date.now()).toISOString()],
  );
  // Explicit ids narrow the purge and bypass keep_until (including an empty list).
  const drills = onlyIds ? all.filter((d) => onlyIds.includes(d.id)) : all;
  const result: PurgeResult = { incidents: 0, channels_archived: 0, channels_failed: 0 };
  for (const { id } of drills) {
    const channels = await db.all<{ channel: string }>(
      "SELECT channel FROM incident_channels WHERE incident_id = ?",
      [id],
    );
    for (const { channel } of channels) {
      try {
        await slack.archiveChannel(channel);
        result.channels_archived++;
      } catch {
        result.channels_failed++;
      }
    }
    // One batch = one transaction: a purge that fails part-way (e.g. a late row
    // written by post-resolve background work) rolls back instead of leaving a
    // half-deleted incident behind. The caller can simply retry.
    const stmts = [
      env.DB.prepare(
        "DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)",
      ).bind(id),
      env.DB.prepare("DELETE FROM postmortems WHERE incident_id = ?").bind(id),
      // An alert promoted into a drill (Zendesk, partner, on-call) keeps its own
      // row and history; only the link to the drill goes, or the FK blocks the delete.
      unlinkAlertsStatement(env, id),
      ...CHILD_TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE incident_id = ?`).bind(id)),
      deleteDrillStatement(env, id),
    ];
    await env.DB.batch(stmts);
    result.incidents++;
  }
  return result;
}
