// Thin Slack Web API client for personas (user tokens) and the bot (read-only
// lookups). Personas act through the real Slack API, so Slack delivers real
// events to the app under test.
export interface SlackMessage {
  ts: string;
  text?: string;
  user?: string;
  bot_id?: string;
  thread_ts?: string;
  reactions?: { name: string; users: string[] }[];
  blocks?: { type: string; elements?: { action_id?: string; value?: string }[] }[];
}

type SlackParams = Record<string, unknown>;

/** True when every param is a string, number or boolean (undefined is dropped), so form encoding can carry it. */
export function isFlatParams(params: SlackParams): boolean {
  return Object.values(params).every((v) => v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean");
}

/**
 * Call a Slack Web API method. Flat params go form-encoded, because some read
 * methods (pins.list, conversations.info, conversations.history) reject a JSON
 * body with `invalid_arguments`. Params with nested values (chat.postMessage
 * with `blocks`) go as JSON, which those write methods accept.
 */
export async function slackCall<T>(token: string, method: string, params: SlackParams): Promise<T> {
  if (isFlatParams(params)) {
    const form: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined) form[k] = String(v);
    return slackForm<T>(token, method, form);
  }
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as { ok: boolean; error?: string } & T;
  if (!data.ok) throw new Error(`slack ${method} failed: ${data.error}`);
  return data;
}

/** Form-encoded Slack call. Safe for every method whose params are all strings. */
export async function slackForm<T>(token: string, method: string, params: Record<string, string>): Promise<T> {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const data = (await res.json()) as { ok: boolean; error?: string } & T;
  if (!data.ok) throw new Error(`slack ${method} failed: ${data.error}`);
  return data;
}

export interface SlackPinnedItem {
  type: string;
  channel?: string;
  created?: number;
  message?: SlackMessage;
}

export interface SlackChannelInfo {
  id: string;
  name?: string;
  is_archived?: boolean;
  topic?: { value: string };
  purpose?: { value: string };
}

/** Pinned items in a channel (the incident card shows role holders, which the practice API doesn't return). */
export async function pins(token: string, channel: string): Promise<SlackPinnedItem[]> {
  const r = await slackForm<{ items?: SlackPinnedItem[] }>(token, "pins.list", { channel });
  return r.items ?? [];
}

/** conversations.info for a channel: name, archived flag, topic and purpose. */
export async function channelInfo(token: string, channel: string): Promise<SlackChannelInfo> {
  const r = await slackForm<{ channel: SlackChannelInfo }>(token, "conversations.info", { channel });
  return r.channel;
}

export class SlackActor {
  readonly token: string;
  readonly label: string;
  userId = "";
  constructor(label: string, token: string) {
    this.label = label;
    this.token = token;
  }
  async init(): Promise<this> {
    const me = await slackCall<{ user_id: string }>(this.token, "auth.test", {});
    this.userId = me.user_id;
    return this;
  }
  async post(channel: string, text: string): Promise<string> {
    const r = await slackCall<{ ts: string }>(this.token, "chat.postMessage", { channel, text });
    return r.ts;
  }
  async react(channel: string, ts: string, name: string): Promise<void> {
    await slackCall(this.token, "reactions.add", { channel, timestamp: ts, name });
  }
  async join(channel: string): Promise<void> {
    await slackCall(this.token, "conversations.join", { channel });
  }
  async history(channel: string, oldest?: string, limit = 50): Promise<SlackMessage[]> {
    const params: Record<string, string> = { channel, limit: String(limit) };
    if (oldest) params.oldest = oldest;
    const r = await slackForm<{ messages: SlackMessage[] }>(this.token, "conversations.history", params);
    return r.messages;
  }
  /** Pinned items in the channel (see `pins`). */
  async pins(channel: string): Promise<SlackPinnedItem[]> {
    return pins(this.token, channel);
  }
  /** Channel name, archived flag, topic and purpose (see `channelInfo`). */
  async channelInfo(channel: string): Promise<SlackChannelInfo> {
    return channelInfo(this.token, channel);
  }
  /** Replies in the thread under `ts`, oldest first (conversations.history never returns these). */
  async replies(channel: string, ts: string, limit = 50): Promise<SlackMessage[]> {
    const r = await slackForm<{ messages: SlackMessage[] }>(this.token, "conversations.replies", { channel, ts, limit: String(limit) });
    return r.messages.filter((m) => m.ts !== ts);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll until `probe` returns a value (not undefined/null/false), or throw after timeoutMs. */
export async function waitFor<T>(what: string, probe: () => Promise<T | undefined | null | false>, timeoutMs = 30_000, everyMs = 1_500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await probe();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for: ${what}${lastErr ? ` (last error: ${String(lastErr)})` : ""}`);
}
