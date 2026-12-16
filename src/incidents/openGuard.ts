/// <reference types="@cloudflare/workers-types" />
// Resolved incidents stay resolved. Human Slack and web paths check this before
// writing, the same way the agent (MCP) paths already do, so a late update,
// status change, severity change or resolve request can't silently reopen or
// edit a closed incident. Someone who finds it broken again declares a new one.
import type { Env } from "../env";
import { D1Db } from "../status/d1";

export async function isIncidentResolved(env: Env, incidentId: string): Promise<boolean> {
  const row = await new D1Db(env.DB).get<{ status: string }>(
    "SELECT status FROM incidents WHERE id = ?",
    [incidentId],
  );
  return row?.status === "resolved";
}

/** What we tell someone whose change was refused because the incident is resolved. */
export function resolvedNotice(incidentId: string): string {
  return `${incidentId} is already resolved, so nothing was changed. If it's broken again, declare a new incident from a channel that isn't an incident channel and mention ${incidentId} in it.`;
}

/**
 * What we tell someone whose update was accepted but then not saved because the
 * incident was resolved before the write ran (#495): the slash command answers
 * before the write, so a resolve can land in between.
 */
export function resolvedBeforeSavedNotice(incidentId: string, what = "update"): string {
  return `${incidentId} was resolved before your ${what} could be saved, so it wasn't added. If it's broken again, declare a new incident from a channel that isn't an incident channel and mention ${incidentId} in it.`;
}

/** The same notice as a channel reply addressed to whoever tried the change. */
export function resolvedReply(incidentId: string, userId?: string): string {
  const notice = resolvedNotice(incidentId);
  return userId ? `<@${userId}> ${notice}` : notice;
}
