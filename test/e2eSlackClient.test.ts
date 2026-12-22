// The E2E harness Slack client picks its body encoding per call: form for flat
// params (some read methods reject JSON with invalid_arguments), JSON for
// nested ones (blocks). No network: fetch is faked.
import { afterEach, describe, expect, it, vi } from "vitest";
import { channelInfo, isFlatParams, pins, SlackActor, slackCall } from "../scripts/e2e/slack";

type Captured = { url: string; contentType: string; body: string };

function fakeFetch(response: Record<string, unknown>): Captured[] {
  const calls: Captured[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      calls.push({ url, contentType: headers["content-type"], body: String(init.body) });
      return new Response(JSON.stringify(response), { headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isFlatParams", () => {
  it("accepts strings, numbers, booleans and undefined", () => {
    expect(isFlatParams({ channel: "C1", limit: 5, inclusive: true, oldest: undefined })).toBe(true);
    expect(isFlatParams({})).toBe(true);
  });
  it("rejects nested values", () => {
    expect(isFlatParams({ channel: "C1", blocks: [{ type: "section" }] })).toBe(false);
    expect(isFlatParams({ channel: "C1", meta: { a: 1 } })).toBe(false);
    expect(isFlatParams({ channel: "C1", x: null })).toBe(false);
  });
});

describe("slackCall encoding", () => {
  it("form-encodes flat params and drops undefined ones", async () => {
    const calls = fakeFetch({ ok: true, items: [] });
    await slackCall("xoxb-test", "pins.list", { channel: "C123", limit: 10, skip: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://slack.com/api/pins.list");
    expect(calls[0].contentType).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ channel: "C123", limit: "10" });
  });

  it("sends JSON when a param is nested", async () => {
    const calls = fakeFetch({ ok: true, ts: "1.2" });
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "hi" } }];
    await slackCall("xoxb-test", "chat.postMessage", { channel: "C123", blocks });
    expect(calls[0].contentType).toBe("application/json; charset=utf-8");
    expect(JSON.parse(calls[0].body)).toEqual({ channel: "C123", blocks });
  });

  it("throws with the Slack error on ok:false", async () => {
    fakeFetch({ ok: false, error: "invalid_arguments" });
    await expect(slackCall("xoxb-test", "conversations.info", { channel: "C1" })).rejects.toThrow(
      "slack conversations.info failed: invalid_arguments",
    );
  });
});

describe("pins and channelInfo helpers", () => {
  it("pins returns the pinned items, form-encoded", async () => {
    const item = { type: "message", channel: "C9", message: { ts: "1.1", text: "card" } };
    const calls = fakeFetch({ ok: true, items: [item] });
    expect(await pins("xoxb-test", "C9")).toEqual([item]);
    expect(calls[0].url).toBe("https://slack.com/api/pins.list");
    expect(calls[0].contentType).toBe("application/x-www-form-urlencoded");
  });

  it("pins returns [] when Slack omits items", async () => {
    fakeFetch({ ok: true });
    expect(await pins("xoxb-test", "C9")).toEqual([]);
  });

  it("channelInfo returns the channel, form-encoded", async () => {
    const calls = fakeFetch({ ok: true, channel: { id: "C9", name: "inc-42-db", is_archived: false } });
    const actor = new SlackActor("bot", "xoxb-test");
    expect(await actor.channelInfo("C9")).toEqual({ id: "C9", name: "inc-42-db", is_archived: false });
    expect(calls[0].url).toBe("https://slack.com/api/conversations.info");
    expect(new URLSearchParams(calls[0].body).get("channel")).toBe("C9");
    expect(await channelInfo("xoxb-test", "C9")).toMatchObject({ name: "inc-42-db" });
  });
});
