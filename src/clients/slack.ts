// Injectable Slack client. The real impl calls the Slack Web API; the fake
// records calls so the engine can run in tests and local dev with no Slack.
// See docs/ARCHITECTURE.md §4 (outbound = Web API).

export interface SlackMessage {
  user: string;
  text: string;
  ts: string;
  /** Posted by a bot user (ours or another), not a person. Set by history(). */
  bot?: boolean;
  /** Slack's message subtype, e.g. "channel_join" or "bot_message", when it has one. */
  subtype?: string;
  /** Replies in this message's thread (top-level messages only). */
  replyCount?: number;
  /** The thread this message belongs to, when it's a reply. */
  threadTs?: string;
}

export interface SlackClient {
  /** Create the incident channel; returns its channel id. */
  createChannel(name: string): Promise<string>;
  /** Archive a channel (conversations.archive). Used to clean up drill channels. */
  archiveChannel(channel: string): Promise<void>;
  /** conversations.unarchive (#624). Optional: a fake may not have it. */
  unarchiveChannel?(channel: string): Promise<void>;
  /** Post a message to a channel; returns the posted message ts. With
   * `threadTs`, the message is a threaded reply under that message. */
  postMessage(channel: string, text: string, threadTs?: string): Promise<string>;
  /** Post a Block Kit message with fallback text; returns the posted message ts.
   * With `threadTs`, it's a threaded reply under that message. */
  postBlocks(channel: string, text: string, blocks: unknown[], threadTs?: string): Promise<string>;
  /** Post a message only one user in the channel can see (chat.postEphemeral). */
  postEphemeral(channel: string, user: string, text: string): Promise<void>;
  /** An ephemeral Block Kit message (e.g. a confirm button only the sender sees). */
  postEphemeralBlocks(channel: string, user: string, text: string, blocks: unknown[]): Promise<void>;
  /** Edit an existing message in place (chat.update) — used to keep the pinned
   * incident dashboard current without posting a new message each time. */
  updateMessage(channel: string, ts: string, text: string, blocks: unknown[]): Promise<void>;
  /** Pin a message to a channel (pins.add) — pins the incident dashboard so it
   * stays at the top of the channel's pinned items. Idempotent (already_pinned). */
  pin(channel: string, ts: string): Promise<void>;
  /** Read recent messages from a channel (newest last). Top-level only: thread replies are left out. */
  history(channel: string, limit?: number): Promise<SlackMessage[]>;
  /** A thread's messages, parent first (conversations.replies). Optional. */
  replies?(channel: string, threadTs: string, limit?: number): Promise<SlackMessage[]>;
  /** Add a reaction emoji to a message (used to seed ✅/❌ affordances). */
  addReaction(channel: string, ts: string, emoji: string): Promise<void>;
  /** Remove one of the bot's own reactions (reactions.remove). Optional: used to
   * clear seeded ✅/❌ affordances once a decision is made. */
  removeReaction?(channel: string, ts: string, emoji: string): Promise<void>;
  /** Publish a Block Kit view to a user's App Home tab. */
  viewsPublish(userId: string, blocks: unknown[]): Promise<void>;
  /** Open a modal view in response to a trigger (e.g. a Home-tab button). */
  viewsOpen(triggerId: string, view: unknown): Promise<void>;
  /** Replace an open modal (views.update); `hash` guards against a stale update. */
  viewsUpdate?(viewId: string, view: unknown, hash?: string): Promise<void>;
  /** Invite users to a channel (used to add stakeholders to incident channels). */
  inviteToChannel(channel: string, userIds: string[]): Promise<void>;
  /** Whether a user id is a bot or app user (users.info), e.g. to refuse
   * escalating to the incident app itself (#335). Optional; throws on failure. */
  isBot?(userId: string): Promise<boolean>;
  /** Whether a user is currently a member of a channel (conversations.members),
   * e.g. so escalating someone who is already in the incident channel counts as
   * acknowledged straight away (#459). Optional; throws on failure. */
  isMember?(channel: string, userId: string): Promise<boolean>;
  /** The channel's current topic (conversations.info), so an unchanged topic
   * isn't set again. Optional. */
  channelTopic?(channel: string): Promise<string>;
  /** Set the channel topic (conversations.setTopic): the one-line live status in
   * the channel header. Optional. */
  setTopic?(channel: string, topic: string): Promise<void>;
}

const SLACK_API = "https://slack.com/api";

/** The fields of a conversations.history message that toSlackMessage reads. */
export interface RawSlackMessage {
  user?: string;
  text?: string;
  ts: string;
  subtype?: string;
  bot_id?: string;
  bot_profile?: { user_id?: string };
  reply_count?: number;
  thread_ts?: string;
}

/**
 * One history message, marked `bot` when a bot user posted it (#554): a
 * `bot_message`, a message with no user, or one whose author IS the bot
 * profile's own user (a bot token). A person's message posted through an app
 * with their own user token also carries bot_id/app_id, but its author is the
 * person, so it stays a person's message.
 */
export function toSlackMessage(m: RawSlackMessage): SlackMessage {
  const bot = m.subtype === "bot_message" || !m.user || (!!m.bot_profile?.user_id && m.bot_profile.user_id === m.user);
  return {
    user: m.user ?? "unknown",
    text: m.text ?? "",
    ts: m.ts,
    ...(bot ? { bot: true } : {}),
    ...(m.subtype ? { subtype: m.subtype } : {}),
    ...(m.reply_count ? { replyCount: m.reply_count } : {}),
    ...(m.thread_ts && m.thread_ts !== m.ts ? { threadTs: m.thread_ts } : {}),
  };
}

/** Real Slack Web API client. */
export class WebApiSlackClient implements SlackClient {
  constructor(private readonly botToken: string) {}

  private async call<T>(method: string, body: unknown): Promise<T> {
    const res = await fetch(`${SLACK_API}/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.botToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as { ok: boolean; error?: string } & Record<
      string,
      unknown
    >;
    if (!data.ok) throw new Error(`slack ${method} failed: ${data.error}`);
    return data as T;
  }

  async createChannel(name: string): Promise<string> {
    const data = await this.call<{ channel: { id: string } }>(
      "conversations.create",
      { name },
    );
    return data.channel.id;
  }

  async unarchiveChannel(channel: string): Promise<void> {
    try {
      await this.call("conversations.unarchive", { channel });
    } catch (e) {
      // Not archived is the outcome we wanted.
      if (!String(e).includes("not_archived")) throw e;
    }
  }

  async archiveChannel(channel: string): Promise<void> {
    try {
      await this.call("conversations.archive", { channel });
    } catch (e) {
      // Already archived is the outcome we wanted.
      if (!String(e).includes("already_archived")) throw e;
    }
  }

  async postMessage(channel: string, text: string, threadTs?: string): Promise<string> {
    const data = await this.call<{ ts: string }>("chat.postMessage", {
      channel,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    return data.ts;
  }

  async postEphemeral(channel: string, user: string, text: string): Promise<void> {
    await this.call("chat.postEphemeral", { channel, user, text });
  }

  async postEphemeralBlocks(channel: string, user: string, text: string, blocks: unknown[]): Promise<void> {
    await this.call("chat.postEphemeral", { channel, user, text, blocks });
  }

  async postBlocks(channel: string, text: string, blocks: unknown[], threadTs?: string): Promise<string> {
    const data = await this.call<{ ts: string }>("chat.postMessage", {
      channel,
      text,
      blocks,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    return data.ts;
  }

  async updateMessage(channel: string, ts: string, text: string, blocks: unknown[]): Promise<void> {
    await this.call("chat.update", { channel, ts, text, blocks });
  }

  async pin(channel: string, ts: string): Promise<void> {
    try {
      await this.call("pins.add", { channel, timestamp: ts });
    } catch {
      // Pinning is cosmetic and best-effort: an already-pinned message, or a
      // workspace without the pins:write scope, must NOT propagate — the sticky
      // dashboard still works (it edits in place) whether or not it is pinned.
    }
  }

  async history(channel: string, limit = 50): Promise<SlackMessage[]> {
    const data = await this.call<{ messages: RawSlackMessage[] }>("conversations.history", { channel, limit });
    // Slack returns newest-first; reverse to chronological.
    return data.messages.slice().reverse().map(toSlackMessage);
  }

  async replies(channel: string, threadTs: string, limit = 50): Promise<SlackMessage[]> {
    const data = await this.call<{ messages: RawSlackMessage[] }>("conversations.replies", { channel, ts: threadTs, limit });
    // Slack returns the parent first, then replies oldest first.
    return data.messages.map(toSlackMessage);
  }

  async addReaction(channel: string, ts: string, emoji: string): Promise<void> {
    try {
      await this.call("reactions.add", { channel, timestamp: ts, name: emoji });
    } catch (e) {
      // already_reacted is benign (e.g. re-seeding an affordance).
      if (!String(e).includes("already_reacted")) throw e;
    }
  }

  async removeReaction(channel: string, ts: string, emoji: string): Promise<void> {
    try {
      await this.call("reactions.remove", { channel, timestamp: ts, name: emoji });
    } catch (e) {
      // no_reaction is benign: the reaction was never there or already gone.
      if (!String(e).includes("no_reaction")) throw e;
    }
  }

  async viewsPublish(userId: string, blocks: unknown[]): Promise<void> {
    await this.call("views.publish", {
      user_id: userId,
      view: { type: "home", blocks },
    });
  }

  async viewsOpen(triggerId: string, view: unknown): Promise<void> {
    await this.call("views.open", { trigger_id: triggerId, view });
  }

  async viewsUpdate(viewId: string, view: unknown, hash?: string): Promise<void> {
    await this.call("views.update", { view_id: viewId, view, ...(hash ? { hash } : {}) });
  }

  async channelTopic(channel: string): Promise<string> {
    // conversations.info takes form-encoded args, like users.info.
    const res = await fetch(`${SLACK_API}/conversations.info`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.botToken}`,
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: new URLSearchParams({ channel }).toString(),
    });
    const data = (await res.json()) as { ok: boolean; error?: string; channel?: { topic?: { value?: string } } };
    if (!data.ok) throw new Error(`slack conversations.info failed: ${data.error}`);
    return data.channel?.topic?.value ?? "";
  }

  async setTopic(channel: string, topic: string): Promise<void> {
    await this.call("conversations.setTopic", { channel, topic });
  }

  async isBot(userId: string): Promise<boolean> {
    if (userId === "USLACKBOT") return true;
    // users.info takes form-encoded args, not JSON (same as users.list in people.ts).
    const res = await fetch(`${SLACK_API}/users.info`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.botToken}`,
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: new URLSearchParams({ user: userId }).toString(),
    });
    const data = (await res.json()) as { ok: boolean; error?: string; user?: { is_bot?: boolean; is_app_user?: boolean } };
    if (!data.ok) throw new Error(`slack users.info failed: ${data.error}`);
    return !!(data.user?.is_bot || data.user?.is_app_user);
  }

  async isMember(channel: string, userId: string): Promise<boolean> {
    let cursor = "";
    // Incident channels are small; cap the pages so a huge channel can't loop long.
    for (let page = 0; page < 10; page++) {
      const data = await this.call<{ members?: string[]; response_metadata?: { next_cursor?: string } }>(
        "conversations.members",
        cursor ? { channel, limit: 1000, cursor } : { channel, limit: 1000 },
      );
      if (data.members?.includes(userId)) return true;
      cursor = data.response_metadata?.next_cursor ?? "";
      if (!cursor) return false;
    }
    return false;
  }

  async inviteToChannel(channel: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    try {
      await this.call("conversations.invite", {
        channel,
        users: userIds.join(","),
      });
    } catch (e) {
      // Benign: someone already in the channel, or the bot re-inviting itself.
      const msg = String(e);
      if (
        !msg.includes("already_in_channel") &&
        !msg.includes("cant_invite_self")
      ) {
        throw e;
      }
    }
  }
}
