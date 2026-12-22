// Recent channel chat for the @mention answerer (#554): what people have been
// saying in the incident channel, so "what's the latest?" isn't answered from
// the posted timeline alone. Read live from Slack (conversations.history) at
// answer time, so a message posted seconds before the question is included
// whatever order Slack delivers events in. Falls back to the stored transcript
// (incident_messages) if the Slack call fails.

import type { Env } from "../env";
import type { SlackClient, SlackMessage } from "../clients/slack";
import { setClientOverride, slackClientFor } from "../clients/deps";
import { D1Db } from "../status/d1";
import { neutralizeBroadcasts } from "../slack/escape";

export interface ChatLine {
  at: string; // ISO time
  user: string; // Slack user id
  text: string;
}

export interface RecentChat {
  lines: ChatLine[];
  source: "slack" | "stored" | "none";
}

/** How many human messages the answerer sees, and how much of each. */
export const CHAT_LIMIT = 30;
const CHAT_TEXT_MAX = 500;
const CHAT_TOTAL_MAX = 6_000;
/** System messages that aren't anyone talking. */
const SYSTEM_SUBTYPES = new Set([
  "bot_message", "channel_join", "channel_leave", "channel_topic", "channel_purpose", "channel_name",
  "channel_archive", "channel_unarchive", "pinned_item", "unpinned_item", "group_join", "group_leave",
]);

export function __setRecentChatSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("recentChat", f);
}

function tsToIso(ts: string): string {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : new Date().toISOString();
}

/** Keep people's messages only, newest last, trimmed to the answerer's budget. */
function trim(lines: ChatLine[]): ChatLine[] {
  const out: ChatLine[] = [];
  let total = 0;
  for (const l of lines.slice(-CHAT_LIMIT).reverse()) {
    const text = neutralizeBroadcasts(l.text.trim()).slice(0, CHAT_TEXT_MAX);
    if (!text) continue;
    if (total + text.length > CHAT_TOTAL_MAX) break;
    total += text.length;
    out.push({ ...l, text });
  }
  return out.reverse();
}

function isHuman(m: SlackMessage): boolean {
  return !m.bot && !(m.subtype && SYSTEM_SUBTYPES.has(m.subtype)) && /^[UW][A-Z0-9]+$/.test(m.user);
}

/**
 * The incident channel's recent human chat. `excludeTs` drops the question
 * being answered, so the model doesn't read it back as something "said".
 */
export async function loadRecentChat(
  env: Env,
  incidentId: string,
  opts: { channelId?: string | null; excludeTs?: string } = {},
): Promise<RecentChat> {
  const db = new D1Db(env.DB);
  const channelId = opts.channelId ?? (await db.get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ? ORDER BY created_at DESC LIMIT 1",
    [incidentId],
  ).catch(() => null))?.channel;
  if (channelId) {
    try {
      const messages = await slackClientFor("recentChat", env).history(channelId, 50);
      const lines = messages
        .filter((m) => isHuman(m) && m.ts !== opts.excludeTs)
        .map((m) => ({ at: tsToIso(m.ts), user: m.user, text: m.text }));
      return { lines: trim(lines), source: "slack" };
    } catch {
      /* fall back to the stored transcript */
    }
  }
  try {
    const rows = await db.all<{ slack_user_id: string | null; text: string; ts: string; created_at: string }>(
      "SELECT slack_user_id, text, ts, created_at FROM incident_messages WHERE incident_id = ? AND kind = 'human' " +
        "ORDER BY created_at DESC LIMIT ?",
      [incidentId, CHAT_LIMIT + 1],
    );
    const lines = rows
      .reverse()
      .filter((r) => r.ts !== opts.excludeTs && r.slack_user_id && /^[UW][A-Z0-9]+$/.test(r.slack_user_id))
      .map((r) => ({ at: r.created_at, user: r.slack_user_id as string, text: r.text }));
    return { lines: trim(lines), source: lines.length ? "stored" : "none" };
  } catch {
    return { lines: [], source: "none" };
  }
}
