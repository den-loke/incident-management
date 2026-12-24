import type { SlackClient, SlackMessage } from "./slack";

/**
 * In-memory Slack client for tests and local no-Slack dev. Records outbound
 * calls, stores per-channel messages, and lets callers seed inbound history.
 * When `log` is true (local dev), it prints activity to the console.
 */
export class FakeSlackClient implements SlackClient {
  channels = new Map<string, SlackMessage[]>();
  created: string[] = [];
  archived: string[] = [];
  posted: { channel: string; text: string; ts: string; threadTs?: string }[] = [];
  ephemeral: { channel: string; user: string; text: string; blocks?: unknown[] }[] = [];
  postedBlocks: { channel: string; text: string; blocks: unknown[]; ts: string }[] = [];
  updated: { channel: string; ts: string; text: string; blocks: unknown[] }[] = [];
  pinned: { channel: string; ts: string }[] = [];
  reactions: { channel: string; ts: string; emoji: string }[] = [];
  /** Every reaction call in order, removals included (live `reactions` drops removed ones). */
  reactionLog: { op: "add" | "remove"; channel: string; ts: string; emoji: string }[] = [];
  publishedViews: { userId: string; blocks: unknown[] }[] = [];
  openedViews: { triggerId: string; view: unknown }[] = [];
  invited: { channel: string; userIds: string[] }[] = [];
  /** User ids isBot() reports as bots/apps (#335). */
  bots = new Set<string>(["USLACKBOT"]);
  /** Members per channel that isMember() reports (#459). */
  members = new Map<string, Set<string>>();
  /** Current topic per channel, and every setTopic call in order. */
  topics = new Map<string, string>();
  topicSets: { channel: string; topic: string }[] = [];
  private seq = 0;

  constructor(private readonly log = false) {}

  private nextTs(): string {
    this.seq += 1;
    return `${1700000000 + this.seq}.000000`;
  }

  async isBot(userId: string): Promise<boolean> {
    return this.bots.has(userId);
  }

  async isMember(channel: string, userId: string): Promise<boolean> {
    return this.members.get(channel)?.has(userId) ?? false;
  }

  async channelTopic(channel: string): Promise<string> {
    return this.topics.get(channel) ?? "";
  }

  async setTopic(channel: string, topic: string): Promise<void> {
    this.topics.set(channel, topic);
    this.topicSets.push({ channel, topic });
    if (this.log) console.log(`[fake-slack] setTopic(${channel}): ${topic}`);
  }

  unarchived: string[] = [];
  async unarchiveChannel(channel: string): Promise<void> {
    this.archived = this.archived.filter((c) => c !== channel);
    this.unarchived.push(channel);
  }

  async archiveChannel(channel: string): Promise<void> {
    this.archived.push(channel);
  }

  /** Tests: refuse a name already created, as Slack does (name_taken). Off by default. */
  uniqueChannelNames = false;
  async createChannel(name: string): Promise<string> {
    if (this.uniqueChannelNames && this.created.includes(name)) throw new Error("slack conversations.create failed: name_taken");
    const id = `C_${name}`;
    if (!this.channels.has(id)) this.channels.set(id, []);
    this.created.push(name);
    if (this.log) console.log(`[fake-slack] createChannel(${name}) -> ${id}`);
    return id;
  }

  async postMessage(channel: string, text: string, threadTs?: string): Promise<string> {
    const ts = this.nextTs();
    // A threaded reply is not top-level channel history (conversations.history
    // leaves thread replies out), so it is only recorded in `posted`.
    if (!threadTs) {
      const msgs = this.channels.get(channel) ?? [];
      msgs.push({ user: "incident-bot", text, ts, bot: true });
      this.channels.set(channel, msgs);
    } else {
      this.addReply(channel, threadTs, { user: "incident-bot", text, ts, bot: true, threadTs });
    }
    this.posted.push(threadTs ? { channel, text, ts, threadTs } : { channel, text, ts });
    if (this.log) console.log(`[fake-slack] postMessage(${channel}): ${text}`);
    return ts;
  }

  async postEphemeral(channel: string, user: string, text: string): Promise<void> {
    this.ephemeral.push({ channel, user, text });
    if (this.log) console.log(`[fake-slack] postEphemeral(${channel}, ${user}): ${text}`);
  }

  async postEphemeralBlocks(channel: string, user: string, text: string, blocks: unknown[]): Promise<void> {
    this.ephemeral.push({ channel, user, text, blocks });
    if (this.log) console.log(`[fake-slack] postEphemeralBlocks(${channel}, ${user}): ${text}`);
  }

  async postBlocks(channel: string, text: string, blocks: unknown[], threadTs?: string): Promise<string> {
    const ts = await this.postMessage(channel, text, threadTs);
    this.postedBlocks.push({ channel, text, blocks, ts });
    return ts;
  }

  async updateMessage(channel: string, ts: string, text: string, blocks: unknown[]): Promise<void> {
    this.updated.push({ channel, ts, text, blocks });
    // Reflect the edit in stored state so history/postedBlocks stay coherent.
    const msgs = this.channels.get(channel) ?? [];
    const msg = msgs.find((m) => m.ts === ts);
    if (msg) msg.text = text;
    const pb = this.postedBlocks.find((b) => b.channel === channel && b.ts === ts);
    if (pb) {
      pb.text = text;
      pb.blocks = blocks;
    }
    if (this.log) console.log(`[fake-slack] updateMessage(${channel}, ${ts}): ${text}`);
  }

  async pin(channel: string, ts: string): Promise<void> {
    this.pinned.push({ channel, ts });
    if (this.log) console.log(`[fake-slack] pin(${channel}, ${ts})`);
  }

  async addReaction(channel: string, ts: string, emoji: string): Promise<void> {
    this.reactions.push({ channel, ts, emoji });
    this.reactionLog.push({ op: "add", channel, ts, emoji });
    if (this.log) console.log(`[fake-slack] addReaction(${channel}, ${ts}, :${emoji}:)`);
  }

  async removeReaction(channel: string, ts: string, emoji: string): Promise<void> {
    this.reactions = this.reactions.filter((r) => !(r.channel === channel && r.ts === ts && r.emoji === emoji));
    this.reactionLog.push({ op: "remove", channel, ts, emoji });
    if (this.log) console.log(`[fake-slack] removeReaction(${channel}, ${ts}, :${emoji}:)`);
  }

  async viewsPublish(userId: string, blocks: unknown[]): Promise<void> {
    // Keep only the latest published view per user (mirrors Slack's semantics).
    this.publishedViews = this.publishedViews.filter((v) => v.userId !== userId);
    this.publishedViews.push({ userId, blocks });
    if (this.log) console.log(`[fake-slack] viewsPublish(${userId}) ${blocks.length} blocks`);
  }

  async viewsOpen(triggerId: string, view: unknown): Promise<void> {
    this.openedViews.push({ triggerId, view });
    if (this.log) console.log(`[fake-slack] viewsOpen(${triggerId})`);
  }

  updatedViews: { viewId: string; view: unknown; hash?: string }[] = [];
  async viewsUpdate(viewId: string, view: unknown, hash?: string): Promise<void> {
    this.updatedViews.push({ viewId, view, hash });
    if (this.log) console.log(`[fake-slack] viewsUpdate(${viewId})`);
  }

  async inviteToChannel(channel: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    this.invited.push({ channel, userIds });
    if (this.log) console.log(`[fake-slack] inviteToChannel(${channel}, ${userIds.join(",")})`);
  }

  /** Thread replies per channel and parent ts (not in history, as in Slack). */
  threads = new Map<string, SlackMessage[]>();

  private addReply(channel: string, parentTs: string, m: SlackMessage): void {
    const key = `${channel}:${parentTs}`;
    this.threads.set(key, [...(this.threads.get(key) ?? []), m]);
  }

  async history(channel: string, limit = 50): Promise<SlackMessage[]> {
    const msgs = this.channels.get(channel) ?? [];
    return msgs.slice(-limit).map((m) => {
      const n = this.threads.get(`${channel}:${m.ts}`)?.length ?? 0;
      return n ? { ...m, replyCount: n } : m;
    });
  }

  async replies(channel: string, threadTs: string, limit = 50): Promise<SlackMessage[]> {
    const parent = (this.channels.get(channel) ?? []).find((m) => m.ts === threadTs);
    return [...(parent ? [parent] : []), ...(this.threads.get(`${channel}:${threadTs}`) ?? [])].slice(0, limit);
  }

  /** Test/dev helper: a person's reply in a thread (left out of history, as in Slack). */
  seedReply(channel: string, parentTs: string, user: string, text: string): string {
    const ts = this.nextTs();
    this.addReply(channel, parentTs, { user, text, ts, threadTs: parentTs });
    return ts;
  }

  /** Test/dev helper: inject an inbound human message into a channel. */
  seedMessage(channel: string, user: string, text: string): void {
    const msgs = this.channels.get(channel) ?? [];
    msgs.push({ user, text, ts: this.nextTs() });
    this.channels.set(channel, msgs);
  }
}
