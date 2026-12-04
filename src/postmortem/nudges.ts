/// <reference types="@cloudflare/workers-types" />
// Overdue action-item nudges (#275): DM the owner of an open follow-up that is
// past its due date. Backs off (every 3 days, at most 3 nudges); changing the
// due date or owner re-arms it. Piggybacks the 1-minute sweep.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { auditSystem } from "../audit/log";
import type { SlackClient } from "../clients/slack";
import { WebApiSlackClient } from "../clients/slack";
import { FakeSlackClient } from "../clients/fakeSlack";

export const NUDGE_GAP_MS = 3 * 24 * 60 * 60 * 1000;
export const MAX_NUDGES = 3;

let slackOverride: ((env: Env) => SlackClient) | undefined;
export function __setNudgeSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  slackOverride = f;
}
function buildSlack(env: Env): SlackClient {
  if (slackOverride) return slackOverride(env);
  if (env.AUTH_MODE === "bypass") return new FakeSlackClient(true);
  return new WebApiSlackClient(env.SLACK_BOT_TOKEN);
}

interface Row {
  id: string;
  description: string;
  owner_slack_id: string;
  due_at: string;
  nudge_count: number;
  incident_id: string;
  incident_name: string;
}

export async function sweepActionItemNudges(env: Env, now: Date = new Date()): Promise<{ nudged: number }> {
  const db = new D1Db(env.DB);
  const nowIso = now.toISOString();
  const rows = await db.all<Row>(
    `SELECT ai.id, ai.description, ai.owner_slack_id, ai.due_at, ai.nudge_count,
            i.id AS incident_id, i.name AS incident_name
       FROM postmortem_action_items ai
       JOIN postmortems pm ON pm.id = ai.postmortem_id
       JOIN incidents i ON i.id = pm.incident_id
      WHERE ai.done = 0 AND ai.owner_slack_id IS NOT NULL AND ai.due_at IS NOT NULL
        AND ai.due_at < ? AND ai.nudge_count < ? AND i.is_drill = 0
        AND (ai.last_nudged_at IS NULL OR ai.last_nudged_at < ?)
      LIMIT 25`,
    [nowIso, MAX_NUDGES, new Date(now.getTime() - NUDGE_GAP_MS).toISOString()],
  );
  let nudged = 0;
  for (const r of rows) {
    const days = Math.max(1, Math.floor((now.getTime() - Date.parse(r.due_at)) / 86_400_000));
    const text =
      `:alarm_clock: <@${r.owner_slack_id}> your follow-up from ${r.incident_id} (${r.incident_name}) ` +
      `is overdue by ${days} day${days === 1 ? "" : "s"}: _${r.description}_. ` +
      `Mark it done on the incident's post-mortem, or move the due date if it has slipped.`;
    try {
      await buildSlack(env).postMessage(r.owner_slack_id, text);
      await db.run("UPDATE postmortem_action_items SET nudge_count = nudge_count + 1, last_nudged_at = ? WHERE id = ?", [nowIso, r.id]);
      await auditSystem(env, "followups", "followup.nudge", { type: "incident", id: r.incident_id }, { item: r.id, owner: r.owner_slack_id });
      nudged++;
    } catch {
      /* best-effort; retried next sweep */
    }
  }
  return { nudged };
}
