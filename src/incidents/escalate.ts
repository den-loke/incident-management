// Escalating a person into an incident (#279). One place for the three entry
// points (@bot, /incident escalate, the control modal) so that:
//   1. "escalated" is only announced when the DM was actually delivered;
//      otherwise the channel says it failed and to try someone else;
//   2. the target joining the channel (or posting in it) is recorded as an
//      acknowledgement, and the channel sees "X acknowledged".

import type { Env } from "../env";
import type { SlackClient } from "../clients/slack";
import { D1Db } from "../status/d1";
import { auditSlack } from "../audit/log";

/** An escalation is only acknowledged by a join/post within this long. */
export const ESCALATE_ACK_WINDOW_MS = 60 * 60_000;

export interface EscalateArgs {
  incidentId: string;
  channelId: string;
  from: string;
  target: string;
  /** Pre-formatted reason suffix, e.g. `: “need eyes”` or `.` */
  reason: string;
  via: string;
}

/** DM the target and announce in the channel. Returns whether the DM landed. */
export async function escalateToUser(env: Env, slack: SlackClient, a: EscalateArgs): Promise<boolean> {
  const delivered = await slack
    .postMessage(a.target, `:rotating_light: <@${a.from}> is pulling you into <#${a.channelId}>${a.reason}`)
    .then(() => true)
    .catch(() => false);
  const text = delivered
    ? `<@${a.from}> escalated to <@${a.target}> for more hands${a.reason}`
    : `:warning: <@${a.from}> tried to escalate to <@${a.target}> but the direct message could not be delivered. Mention them here or try someone else.`;
  await slack.postMessage(a.channelId, text).catch(() => {});
  await auditSlack(env, a.from, "incident.escalate", { type: "incident", id: a.incidentId }, {
    target: a.target,
    via: a.via,
    delivered,
  });
  return delivered;
}

/**
 * If `userId` was recently escalated into this incident and has not been marked
 * acknowledged yet, mark it and say so in the channel. Returns true when it did.
 */
export async function acknowledgeEscalation(
  env: Env,
  slack: SlackClient,
  incidentId: string,
  channelId: string,
  userId: string,
  now = Date.now(),
): Promise<boolean> {
  const db = new D1Db(env.DB);
  const since = new Date(now - ESCALATE_ACK_WINDOW_MS).toISOString();
  const rows = await db.all<{ action: string; actor: string; detail: string | null }>(
    `SELECT action, actor, detail FROM audit_log
      WHERE target_type = 'incident' AND target_id = ? AND at >= ?
        AND action IN ('incident.escalate', 'incident.escalate.ack')
      ORDER BY at ASC`,
    [incidentId, since],
  );
  let pending = false;
  for (const r of rows) {
    let d: { target?: string; delivered?: boolean } = {};
    try {
      d = r.detail ? JSON.parse(r.detail) : {};
    } catch {
      /* ignore malformed detail */
    }
    if (r.action === "incident.escalate" && d.target === userId) pending = true;
    if (r.action === "incident.escalate.ack" && r.actor === `slack:${userId}`) pending = false;
  }
  if (!pending) return false;
  await auditSlack(env, userId, "incident.escalate.ack", { type: "incident", id: incidentId });
  await slack.postMessage(channelId, `:white_check_mark: <@${userId}> acknowledged the escalation and is here.`).catch(() => {});
  return true;
}
