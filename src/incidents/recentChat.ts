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
  /** Posted as a reply in a thread rather than in the channel itself. */
  inThread?: boolean;
}

export interface RecentChat {
  lines: ChatLine[];
  source: "slack" | "stored" | "none";
}

/** How many of the most recent threads with replies are read live. */
const THREADS_READ = 5;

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

/** The same message from two sources (live and stored) has the same author and words. */
function chatKey(user: string, text: string): string {
  return `${user}|${text.replace(/&amp;/g, "&").replace(/\s+/g, " ").trim().toLowerCase()}`;
}

/**
 * The incident channel's recent human chat, from three sources merged and
 * de-duplicated (#561):
 *  1. the channel's top-level messages, read live (conversations.history);
 *  2. the replies in the most recent threads, and in the question's own
 *     thread, read live (conversations.replies), because history leaves
 *     thread replies out and people reply in the bot's answer threads;
 *  3. the stored transcript (incident_messages), which has every message
 *     Slack delivered, thread replies in older threads included, and is the
 *     only source when Slack can't be read.
 * `excludeTs` and `excludeText` drop the question being answered, so the
 * model doesn't read it back as something "said".
 */
export async function loadRecentChat(
  env: Env,
  incidentId: string,
  opts: { channelId?: string | null; excludeTs?: string; excludeText?: string; threadTs?: string } = {},
): Promise<RecentChat> {
  const db = new D1Db(env.DB);
  const channelId = opts.channelId ?? (await db.get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ? ORDER BY created_at DESC LIMIT 1",
    [incidentId],
  ).catch(() => null))?.channel;
  const skipKey = opts.excludeText ? opts.excludeText.replace(/\s+/g, " ").trim().toLowerCase().replace(/&amp;/g, "&") : undefined;
  const seen = new Map<string, ChatLine>();
  const add = (l: ChatLine, ts?: string) => {
    if (ts && ts === opts.excludeTs) return;
    const key = chatKey(l.user, l.text);
    if (skipKey && key.endsWith(`|${skipKey}`)) return;
    const prev = seen.get(key);
    // Keep the earliest sighting (live Slack times are exact; stored times are receipt times).
    if (!prev || l.at < prev.at) seen.set(key, { ...l, inThread: l.inThread || prev?.inThread });
  };
  let source: RecentChat["source"] = "none";

  if (channelId) {
    try {
      const client = slackClientFor("recentChat", env);
      const top = await client.history(channelId, 50);
      source = "slack";
      for (const m of top) if (isHuman(m)) add({ at: tsToIso(m.ts), user: m.user, text: m.text }, m.ts);
      const threads = top.filter((m) => (m.replyCount ?? 0) > 0).slice(-THREADS_READ).map((m) => m.ts);
      if (opts.threadTs && !threads.includes(opts.threadTs)) threads.push(opts.threadTs);
      if (client.replies) {
        for (const parent of threads) {
          try {
            for (const r of await client.replies(channelId, parent, 50)) {
              if (r.ts !== parent && isHuman(r)) add({ at: tsToIso(r.ts), user: r.user, text: r.text, inThread: true }, r.ts);
            }
          } catch {
            /* one thread failing doesn't stop the rest */
          }
        }
      }
    } catch {
      /* Slack unreadable: the stored transcript below is all there is */
    }
  }
  try {
    const rows = await db.all<{ slack_user_id: string | null; text: string; ts: string; created_at: string }>(
      "SELECT slack_user_id, text, ts, created_at FROM incident_messages WHERE incident_id = ? AND kind = 'human' " +
        "ORDER BY created_at DESC LIMIT ?",
      [incidentId, CHAT_LIMIT + 1],
    );
    for (const r of rows) {
      if (!r.slack_user_id || !/^[UW][A-Z0-9]+$/.test(r.slack_user_id)) continue;
      add({ at: r.created_at, user: r.slack_user_id, text: r.text }, r.ts);
    }
    if (source === "none" && rows.length) source = "stored";
  } catch {
    /* nothing stored to add */
  }
  const lines = [...seen.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return { lines: trim(lines), source: lines.length ? source : source === "slack" ? "slack" : "none" };
}
