/// <reference types="@cloudflare/workers-types" />
// Drill teams (#317). A drill must never invite, page or name the real teams,
// so drills have their own: Drill Engineering, Drill Support and Drill
// Stakeholders. They are always app-managed (migration 0041), never a Slack
// group, because being on one means agreeing to be pulled into practice runs,
// possibly at night.
//
// The drill on-call is not a calendar rotation. Drill pages take turns through
// Drill Engineering in list order: the first drill page goes to the first
// person, the next one to the second, and so on. Level 1 of the ladder is the
// person after them.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { Responder } from "../oncall/rotation";

export type DrillTeamKey = "engineering" | "support" | "stakeholders";
export const DRILL_TEAM_KEYS: DrillTeamKey[] = ["engineering", "support", "stakeholders"];

const LABELS: Record<DrillTeamKey, string> = {
  engineering: "Drill Engineering",
  support: "Drill Support",
  stakeholders: "Drill Stakeholders",
};

export interface DrillTeam {
  key: DrillTeamKey;
  label: string;
  /** Slack user ids, in list order. */
  members: string[];
  /** Phone a drill page uses for each member (own number, else their real on-call one). */
  phones: Record<string, string | null>;
}

export function isDrillTeamKey(v: unknown): v is DrillTeamKey {
  return v === "engineering" || v === "support" || v === "stakeholders";
}

/** E.164, as the on-call roster stores it. */
export function isPhone(v: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(v);
}

interface Row {
  team_key: DrillTeamKey;
  slack_user_id: string;
  phone: string | null;
}

async function rows(env: Env, key?: DrillTeamKey): Promise<Row[]> {
  // The real roster's number is the fallback, so someone on both lists types it once.
  return new D1Db(env.DB).all<Row>(
    `SELECT m.team_key, m.slack_user_id, COALESCE(NULLIF(m.phone, ''), r.phone) AS phone
       FROM drill_team_members m
       LEFT JOIN oncall_responders r ON r.id = m.slack_user_id
      ${key ? "WHERE m.team_key = ?" : ""}
      ORDER BY m.sort_order, m.created_at, m.slack_user_id`,
    key ? [key] : [],
  );
}

/** All three drill teams, in a fixed order. */
export async function resolveDrillTeams(env: Env): Promise<DrillTeam[]> {
  const all = await rows(env);
  return DRILL_TEAM_KEYS.map((key) => {
    const mine = all.filter((r) => r.team_key === key);
    return {
      key,
      label: LABELS[key],
      members: mine.map((r) => r.slack_user_id),
      phones: Object.fromEntries(mine.map((r) => [r.slack_user_id, r.phone])),
    };
  });
}

/** Slack user ids on one drill team, in list order. */
export async function drillTeamMembers(env: Env, key: DrillTeamKey): Promise<string[]> {
  return (await rows(env, key)).map((r) => r.slack_user_id);
}

/**
 * Add someone to a drill team (at the end of the list) or change their phone.
 * `phone` undefined leaves an existing number alone; null clears it.
 */
export async function addDrillTeamMember(
  env: Env,
  key: DrillTeamKey,
  userId: string,
  phone?: string | null,
): Promise<"added" | "updated" | "noop"> {
  const db = new D1Db(env.DB);
  const existing = await db.get<{ phone: string | null }>(
    "SELECT phone FROM drill_team_members WHERE team_key = ? AND slack_user_id = ?",
    [key, userId],
  );
  if (existing) {
    if (phone === undefined || phone === existing.phone) return "noop";
    await db.run("UPDATE drill_team_members SET phone = ? WHERE team_key = ? AND slack_user_id = ?", [phone, key, userId]);
    return "updated";
  }
  const max = await db.get<{ m: number }>(
    "SELECT COALESCE(MAX(sort_order), -1) AS m FROM drill_team_members WHERE team_key = ?",
    [key],
  );
  await db.run(
    "INSERT INTO drill_team_members (team_key, slack_user_id, phone, sort_order) VALUES (?, ?, ?, ?)",
    [key, userId, phone ?? null, (max?.m ?? -1) + 1],
  );
  return "added";
}

export async function removeDrillTeamMember(env: Env, key: DrillTeamKey, userId: string): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM drill_team_members WHERE team_key = ? AND slack_user_id = ?")
    .bind(key, userId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * Who a drill page goes to. `turn` is how many drill pages came before this
 * one, so pages take turns through Drill Engineering; `level` 0 is that
 * person, level 1 the one after them (null when there is nobody else).
 */
export async function drillOnCall(env: Env, turn: number, level = 0): Promise<Responder | null> {
  const team = await rows(env, "engineering");
  if (team.length === 0) return null;
  if (level > 0 && team.length < 2) return null;
  const r = team[(((turn + level) % team.length) + team.length) % team.length];
  return { id: r.slack_user_id, name: r.slack_user_id, phone: r.phone, active: 1, sort_order: 0 };
}

/** How many drill pages were sent before `beforeIso` (now when omitted). */
export async function drillTurn(env: Env, beforeIso?: string): Promise<number> {
  const row = await new D1Db(env.DB).get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM oncall_alerts WHERE is_drill = 1${beforeIso ? " AND received_at < ?" : ""}`,
    beforeIso ? [beforeIso] : [],
  );
  return row?.n ?? 0;
}
