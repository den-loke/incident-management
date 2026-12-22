// Feature request board (#164): submit, list, upvote once (toggle), sort,
// status changes by Engineering only, author edit/delete while open, Slack DM
// on status change, and the `/incident request` slash command.
import { env, SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { __setUsergroupClient } from "../src/teams/service";
import { __setRequestsSlackClient } from "../src/requests/api";
import { handleSlackCommand, __setCommandsSlackClient } from "../src/slack/commands";
import { FakeSlackClient } from "../src/clients/fakeSlack";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";
const ENG = "U_FRQ_ENG";
const ALICE = "U_FRQ_ALICE";
const BOB = "U_FRQ_BOB";
const PREFIX = "FRQ ";

let fake: FakeSlackClient;

async function api(method: string, path: string, userId: string | null, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (userId) {
    headers.Cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: userId, team_id: TEAM, name: userId }), SECRET)}`;
  }
  return SELF.fetch(`https://x${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

type Req = { id: string; title: string; details: string | null; status: string; votes: number; voted: boolean; created_by: string };

async function submit(userId: string, title: string, details?: string): Promise<Req> {
  const res = await api("POST", "/api/feature-requests", userId, { title: `${PREFIX}${title}`, details });
  expect(res.status).toBe(201);
  return (await res.json()) as Req;
}

async function list(userId: string, qs = ""): Promise<{ requests: Req[]; can_triage: boolean; viewer: string }> {
  const res = await api("GET", `/api/feature-requests${qs}`, userId);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { requests: Req[]; can_triage: boolean; viewer: string };
  return { ...body, requests: body.requests.filter((r) => r.title.startsWith(PREFIX)) };
}

async function clean() {
  await env.DB.prepare(
    "DELETE FROM feature_request_votes WHERE request_id IN (SELECT id FROM feature_requests WHERE title LIKE ?)",
  ).bind(`${PREFIX}%`).run();
  await env.DB.prepare("DELETE FROM feature_requests WHERE title LIKE ?").bind(`${PREFIX}%`).run();
}

beforeEach(async () => {
  await clean();
  fake = new FakeSlackClient();
  __setRequestsSlackClient(() => fake);
  __setCommandsSlackClient(() => fake);
  __setUsergroupClient({ listUsers: async (id) => (id === "S_ENG_E2E" ? [ENG] : []), setUsers: async () => {} });
});
afterEach(() => {
  __setRequestsSlackClient(undefined);
  __setCommandsSlackClient(undefined);
  __setUsergroupClient(null);
});
afterAll(async () => {
  await clean();
  await env.DB.prepare("DELETE FROM audit_log WHERE action LIKE 'feature_request.%' AND actor IN (?, ?, ?, ?, ?, ?)")
    .bind(`web:${ENG}`, `web:${ALICE}`, `web:${BOB}`, `slack:${ENG}`, `slack:${ALICE}`, `slack:${BOB}`)
    .run();
});

describe("feature request board API", () => {
  it("requires a session", async () => {
    expect((await api("GET", "/api/feature-requests", null)).status).toBe(401);
    expect((await api("POST", "/api/feature-requests", null, { title: "x" })).status).toBe(401);
  });

  it("submits with the author's vote, and everyone sees it", async () => {
    const r = await submit(ALICE, "Dark mode", "Easier at 3am");
    expect(r).toMatchObject({ status: "open", votes: 1, voted: true, created_by: ALICE, details: "Easier at 3am" });
    const asBob = await list(BOB);
    const seen = asBob.requests.find((x) => x.id === r.id)!;
    expect(seen).toMatchObject({ votes: 1, voted: false });
    expect(asBob.viewer).toBe(BOB);
  });

  it("validates the title", async () => {
    expect((await api("POST", "/api/feature-requests", ALICE, { title: "  " })).status).toBe(400);
    const long = await api("POST", "/api/feature-requests", ALICE, { title: "x".repeat(141) });
    expect(long.status).toBe(400);
    expect(await long.json()).toEqual({ error: "title_too_long" });
  });

  it("treats zero-width-only titles and details as empty on create and edit (#537)", async () => {
    const blank = await api("POST", "/api/feature-requests", ALICE, { title: "\u200B\u200B\u2060" });
    expect(blank.status).toBe(400);
    expect(await blank.json()).toEqual({ error: "title_required" });

    const r = await submit(ALICE, "Visible title\u200B", "\u200B\u200B");
    expect(r).toMatchObject({ title: `${PREFIX}Visible title`, details: null });

    const edit = await api("PATCH", `/api/feature-requests/${r.id}`, ALICE, { title: "\uFEFF\u200C" });
    expect(edit.status).toBe(400);
    expect(await edit.json()).toEqual({ error: "title_required" });

    await api("PATCH", `/api/feature-requests/${r.id}`, ALICE, { details: "real details" });
    const cleared = await api("PATCH", `/api/feature-requests/${r.id}`, ALICE, { details: "\u200B\u200B" });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()) as Req).toMatchObject({ title: `${PREFIX}Visible title`, details: null });
  });

  it("one vote per person, toggleable and idempotent", async () => {
    const r = await submit(ALICE, "CSV export");
    const vote = (u: string, voted: boolean) => api("POST", `/api/feature-requests/${r.id}/vote`, u, { voted });
    expect(await (await vote(BOB, true)).json()).toEqual({ votes: 2, voted: true });
    expect(await (await vote(BOB, true)).json()).toEqual({ votes: 2, voted: true });
    expect(await (await vote(BOB, false)).json()).toEqual({ votes: 1, voted: false });
    expect(await (await vote(ALICE, false)).json()).toEqual({ votes: 0, voted: false });
    expect((await api("POST", `/api/feature-requests/fr_missing/vote`, BOB, { voted: true })).status).toBe(404);
    expect((await api("POST", `/api/feature-requests/${r.id}/vote`, BOB, {})).status).toBe(400);
  });

  it("sorts by votes by default and by newest on request", async () => {
    const a = await submit(ALICE, "Older but popular");
    await api("POST", `/api/feature-requests/${a.id}/vote`, BOB, { voted: true });
    await api("POST", `/api/feature-requests/${a.id}/vote`, ENG, { voted: true });
    await new Promise((r) => setTimeout(r, 5));
    const b = await submit(BOB, "Newer");
    expect((await list(ALICE)).requests.map((r) => r.id)).toEqual([a.id, b.id]);
    expect((await list(ALICE, "?sort=new")).requests.map((r) => r.id)).toEqual([b.id, a.id]);
  });

  it("only Engineering changes status, and the author gets a Slack DM", async () => {
    const r = await submit(ALICE, "Statuspage widgets");
    const denied = await api("PATCH", `/api/feature-requests/${r.id}`, ALICE, { status: "planned" });
    expect(denied.status).toBe(403);
    expect((await api("PATCH", `/api/feature-requests/${r.id}`, ENG, { status: "nope" })).status).toBe(400);
    const ok = await api("PATCH", `/api/feature-requests/${r.id}`, ENG, { status: "planned" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Req).status).toBe("planned");
    await vi.waitFor(() => expect(fake.posted.some((p) => p.channel === ALICE && p.text.includes("*Planned*"))).toBe(true));
    expect((await list(ENG, "?status=planned")).requests.map((x) => x.id)).toEqual([r.id]);
    expect((await list(ENG)).can_triage).toBe(true);
    expect((await list(ALICE)).can_triage).toBe(false);
    const audit = await env.DB.prepare("SELECT action, actor FROM audit_log WHERE target_id = ? ORDER BY at").bind(r.id).all();
    expect(audit.results.map((a) => a.action)).toEqual(["feature_request.create", "feature_request.status"]);
  });

  it("the author edits and deletes their own while open; others can't", async () => {
    const r = await submit(ALICE, "Typo'd title");
    expect((await api("PATCH", `/api/feature-requests/${r.id}`, BOB, { title: `${PREFIX}hijack` })).status).toBe(403);
    expect((await api("DELETE", `/api/feature-requests/${r.id}`, BOB)).status).toBe(403);
    const edited = await api("PATCH", `/api/feature-requests/${r.id}`, ALICE, { title: `${PREFIX}Fixed title`, details: "more" });
    expect(((await edited.json()) as Req)).toMatchObject({ title: `${PREFIX}Fixed title`, details: "more" });
    await api("PATCH", `/api/feature-requests/${r.id}`, ENG, { status: "planned" });
    expect((await api("PATCH", `/api/feature-requests/${r.id}`, ALICE, { title: `${PREFIX}late edit` })).status).toBe(403);
    expect((await api("DELETE", `/api/feature-requests/${r.id}`, ALICE)).status).toBe(403);
    expect((await api("DELETE", `/api/feature-requests/${r.id}`, ENG)).status).toBe(200);
    expect((await list(ALICE)).requests.find((x) => x.id === r.id)).toBeUndefined();
    const votes = await env.DB.prepare("SELECT COUNT(*) AS n FROM feature_request_votes WHERE request_id = ?").bind(r.id).first<{ n: number }>();
    expect(votes?.n).toBe(0);
  });
});

describe("/incident request", () => {
  const enc = new TextEncoder();
  async function run(text: string, user = BOB) {
    const raw = new URLSearchParams({ command: "/incident", text, user_id: user, channel_id: "C_ANY", trigger_id: "t" }).toString();
    const ts = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${ts}:${raw}`));
    const sig = `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    const ctx = createExecutionContext();
    const res = await handleSlackCommand(
      new Request("https://x/slack/commands", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
        body: raw,
      }),
      env as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return (await res.json()) as { text: string };
  }

  it("adds a request with the caller's vote from any channel", async () => {
    const out = await run(`request ${PREFIX}Slack digest of open requests`);
    expect(out.text).toContain("Added *FRQ Slack digest of open requests*");
    expect(out.text).toContain("/requests?id=fr_");
    const mine = (await list(BOB)).requests.find((r) => r.title === `${PREFIX}Slack digest of open requests`);
    expect(mine).toMatchObject({ created_by: BOB, votes: 1, voted: true });
  });

  it("bare request links to the board", async () => {
    const out = await run("request");
    expect(out.text).toContain("Usage: `/incident request <your idea>`");
    expect(out.text).toContain("/requests|Feature requests>");
  });

  it("a request of only zero-width characters gets the usage reply (#537)", async () => {
    const out = await run("request \u200B\u2060");
    expect(out.text).toContain("Usage: `/incident request <your idea>`");
  });
});
