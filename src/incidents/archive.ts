// Archiving drills and force-closed incidents (#624). Archive = the Slack
// channel is archived and the incident leaves the default lists (web list,
// App Home, MCP list_incidents). Nothing is deleted: the page, timeline and
// audit log stay readable by link, and "Show archived" brings them back.
// Unarchive restores it to the lists and unarchives the channel where Slack
// allows it. Metrics are unchanged (drills and force-closed incidents are
// already left out of them). Purge (drills.ts) stays separate: it deletes.
//
// Only closed incidents can be archived, and for now only drills and
// force-closed incidents: an ordinary resolved incident isn't included.

import type { Env } from "../env";
import type { SlackClient } from "../clients/slack";
import { D1Db } from "../status/d1";
import { recordAudit, type AuditSource } from "../audit/log";
import { setArchived } from "./store";
import { setClientOverride, slackClientFor } from "../clients/deps";

/** Test seam for the archive paths' Slack client. */
export function __setArchiveSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("archive", f);
}
export function archiveSlack(env: Env): SlackClient {
  return slackClientFor("archive", env);
}

interface ArchiveRow {
  id: string;
  status: string;
  is_drill: number;
  force_closed_at: string | null;
  archived_at: string | null;
}

export type ArchiveResult =
  | { ok: true; incidentId: string; already?: boolean; channel: "archived" | "unarchived" | "none" | "failed"; channelError?: string }
  | { ok: false; incidentId: string; error: "not_found" | "open" | "not_archivable" | "not_archived"; message: string };

/** Can this incident be archived? Closed, and a drill or force closed. */
export function archivable(r: Pick<ArchiveRow, "status" | "is_drill" | "force_closed_at">): boolean {
  return r.status === "resolved" && (r.is_drill === 1 || r.force_closed_at !== null);
}

async function load(env: Env, incidentId: string): Promise<{ row: ArchiveRow | null; channel: string | null }> {
  const db = new D1Db(env.DB);
  const row = await db.get<ArchiveRow>("SELECT id, status, is_drill, force_closed_at, archived_at FROM incidents WHERE id = ?", [incidentId]);
  const ch = await db.get<{ channel: string }>("SELECT channel FROM incident_channels WHERE incident_id = ? ORDER BY created_at DESC LIMIT 1", [incidentId]).catch(() => null);
  return { row, channel: ch?.channel ?? null };
}

/** Archive one incident. `actor` is audit-style: web:U…, slack:U…. */
export async function archiveIncident(env: Env, slack: SlackClient, incidentId: string, actor: string, source: AuditSource): Promise<ArchiveResult> {
  const { row, channel } = await load(env, incidentId);
  if (!row) return { ok: false, incidentId, error: "not_found", message: `No incident ${incidentId}.` };
  if (row.status !== "resolved") {
    return { ok: false, incidentId, error: "open", message: `${incidentId} is still open: resolve or force close it first, then archive it.` };
  }
  if (!archivable(row)) {
    return { ok: false, incidentId, error: "not_archivable", message: `Only drills and force-closed incidents can be archived. ${incidentId} is a resolved incident.` };
  }
  if (row.archived_at) return { ok: true, incidentId, already: true, channel: "none" };
  let channelResult: "archived" | "none" | "failed" = "none";
  let channelError: string | undefined;
  if (channel) {
    try {
      await slack.archiveChannel(channel);
      channelResult = "archived";
    } catch (e) {
      // The incident is still archived: the channel can be archived by hand.
      channelResult = "failed";
      channelError = String(e).slice(0, 200);
    }
  }
  await setArchived(env, incidentId, new Date().toISOString(), actor);
  await recordAudit(env, { actor, action: "incident.archive", target_type: "incident", target_id: incidentId, source, detail: { channel: channelResult, ...(channelError ? { channel_error: channelError } : {}) } });
  return { ok: true, incidentId, channel: channelResult, ...(channelError ? { channelError } : {}) };
}

/** Unarchive: back in the lists, and the channel unarchived where Slack allows it. */
export async function unarchiveIncident(env: Env, slack: SlackClient, incidentId: string, actor: string, source: AuditSource): Promise<ArchiveResult> {
  const { row, channel } = await load(env, incidentId);
  if (!row) return { ok: false, incidentId, error: "not_found", message: `No incident ${incidentId}.` };
  if (!row.archived_at) return { ok: false, incidentId, error: "not_archived", message: `${incidentId} isn't archived.` };
  let channelResult: "unarchived" | "none" | "failed" = "none";
  let channelError: string | undefined;
  if (channel) {
    try {
      if (!slack.unarchiveChannel) throw new Error("unarchive is not available");
      await slack.unarchiveChannel(channel);
      channelResult = "unarchived";
    } catch (e) {
      channelResult = "failed";
      channelError = String(e).slice(0, 200);
    }
  }
  await setArchived(env, incidentId, null, null);
  await recordAudit(env, { actor, action: "incident.unarchive", target_type: "incident", target_id: incidentId, source, detail: { channel: channelResult, ...(channelError ? { channel_error: channelError } : {}) } });
  return { ok: true, incidentId, channel: channelResult, ...(channelError ? { channelError } : {}) };
}

/** Drills archive themselves this long after they close, or after an unarchive (#626). */
export const AUTO_ARCHIVE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** At most this many per sweep, so a first-run backlog stays inside Slack's rate limits. */
const AUTO_ARCHIVE_BATCH = 5;

/**
 * Cron (each minute): archive drills closed (resolved or force closed) at
 * least 7 days ago, and not unarchived in the last 7 days, through the same
 * path as the Archive button. One short line goes in the channel first.
 * Open drills and real incidents (force closed or not) are never archived
 * automatically. Best-effort: one failure doesn't stop the rest.
 */
export async function sweepAutoArchiveDrills(env: Env, now: Date = new Date()): Promise<{ archived: number }> {
  const cutoff = new Date(now.getTime() - AUTO_ARCHIVE_AFTER_MS).toISOString();
  const rows = await new D1Db(env.DB).all<{ id: string; channel: string | null }>(
    `SELECT i.id, (SELECT c.channel FROM incident_channels c WHERE c.incident_id = i.id ORDER BY c.created_at DESC LIMIT 1) AS channel
       FROM incidents i
      WHERE i.is_drill = 1 AND i.status = 'resolved' AND i.archived_at IS NULL
        AND i.resolved_at IS NOT NULL AND i.resolved_at <= ?
        AND (i.unarchived_at IS NULL OR i.unarchived_at <= ?)
      ORDER BY i.resolved_at ASC
      LIMIT ?`,
    [cutoff, cutoff, AUTO_ARCHIVE_BATCH],
  );
  const slack = archiveSlack(env);
  let archived = 0;
  for (const r of rows) {
    try {
      if (r.channel) {
        await slack.postMessage(r.channel, ":file_cabinet: Archived automatically, 7 days after this drill closed. The record stays on the incident page.").catch(() => {});
      }
      const out = await archiveIncident(env, slack, r.id, "system:auto-archive", "system");
      if (out.ok && !out.already) archived++;
    } catch {
      /* the next sweep tries again */
    }
  }
  return { archived };
}
