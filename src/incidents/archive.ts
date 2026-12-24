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
