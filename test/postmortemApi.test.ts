import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import { __setPostmortemSummarizer } from "../src/postmortem/service";
import { __setJointResolveSlackClient, requestResolve, confirmResolve } from "../src/incidents/jointResolve";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { D1Db } from "../src/status/d1";
import { PostmortemStore } from "../src/postmortem/store";
import type { PostmortemWithItems } from "../src/postmortem/types";
import worker from "../src/index";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";

async function cookie() {
  const s = makeSession({ user_id: "U1", team_id: TEAM, name: "Den" });
  return `${SESSION_COOKIE}=${await signSession(s, SECRET)}`;
}
function req(method: string, path: string, c: string | null, body?: unknown) {
  return SELF.fetch(`https://example.com${path}`, {
    method,
    headers: { "content-type": "application/json", ...(c ? { Cookie: c } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function channelOf(incidentId: string): Promise<string> {
  const row = await new D1Db(env.DB).get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return row?.channel ?? "";
}

async function declareAndResolve(c: string): Promise<string> {
  const d = (await (await req("POST", "/api/incidents", c, { name: "Checkout 500s" })).json()) as {
    incidentId: string;
  };
  await req("POST", `/api/incidents/${d.incidentId}/updates`, c, {
    body: "Rolling back the bad deploy",
    status: "identified",
  });
  // Joint sign-off resolve driven in-isolate (SELF.fetch's waitUntil resolve is
  // not reliably visible to env.DB — see project.incident.workers_pool_limits).
  const channel = await channelOf(d.incidentId);
  await requestResolve(env as any, d.incidentId, channel, "U_ENG", "Fixed");
  await confirmResolve(env as any, d.incidentId, "U_SUPPORT");
  return d.incidentId;
}

describe("post-mortem API", () => {
  beforeEach(() => {
    __setIncidentClientOverrides({
      slack: () => new FakeSlackClient(true),
      summarizer: () => new FakeSummarizer(true),
    });
    __setPostmortemSummarizer(() => new FakeSummarizer());
    __setJointResolveSlackClient(() => new FakeSlackClient(false));
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setPostmortemSummarizer(undefined);
    __setJointResolveSlackClient(undefined);
    for (const t of ["incident_resolution_requests", "postmortem_action_items", "postmortems", "incident_roles", "incident_updates", "incidents", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  it("gates all post-mortem routes behind a session", async () => {
    expect((await req("GET", "/api/incidents/x/postmortem", null)).status).toBe(401);
    expect((await req("POST", "/api/incidents/x/postmortem", null)).status).toBe(401);
    expect((await req("POST", "/api/incidents/x/postmortem/publish", null)).status).toBe(401);
    expect((await req("POST", "/api/postmortem-action-items/x", null)).status).toBe(401);
  });

  it("auto-drafts a post-mortem when an incident resolves", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    const res = await req("GET", `/api/incidents/${id}/postmortem`, c);
    expect(res.status).toBe(200);
    const pm = (await res.json()) as PostmortemWithItems;
    expect(pm.status).toBe("draft");
    expect(pm.summary).toContain("Post-mortem draft");
    expect(pm.action_items.length).toBeGreaterThan(0);
  });

  it("resolve keeps a draft written while the incident was open (#292)", async () => {
    const c = await cookie();
    const d = (await (await req("POST", "/api/incidents", c, { name: "Checkout 500s" })).json()) as { incidentId: string };
    const id = d.incidentId;
    const put = await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      summary: "Hand-written summary",
      impact: "",
      root_cause: "Bad config push",
      contributing_factors: "",
      action_items: ["Add a config lint step", "review the incident timeline"],
    });
    const before = (await put.json()) as PostmortemWithItems;
    const mine = before.action_items[0];
    await req("POST", `/api/postmortem-action-items/${mine.id}`, c, { done: true });

    const channel = await channelOf(id);
    await requestResolve(env as any, id, channel, "U_ENG", "Fixed");
    await confirmResolve(env as any, id, "U_SUPPORT");

    const pm = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    // Written fields survive; empty ones are filled by the automatic draft.
    expect(pm.summary).toBe("Hand-written summary");
    expect(pm.root_cause).toBe("Bad config push");
    expect(pm.impact).not.toBe("");
    // The hand-written item keeps its id and progress; generated items are
    // added after it, minus the one already present (case-insensitive).
    expect(pm.action_items.find((a) => a.id === mine.id)).toMatchObject({ description: "Add a config lint step", done: true });
    expect(pm.action_items.map((a) => a.description)).toEqual([
      "Add a config lint step",
      "review the incident timeline",
      "Add a follow-up action",
    ]);

    // Regenerate stays the explicit way to rewrite the text (#429 keeps items).
    const regen = (await (await req("POST", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(regen.summary).toContain("Post-mortem draft");
  });

  it("Regenerate rewrites the text but keeps follow-ups people already have (#429)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      summary: "Hand-written summary",
      root_cause: "Bad config push",
      action_items: ["Add a config lint step", "add a follow-up action"],
    });
    const before = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    const [owned, other] = before.action_items;
    await req("POST", `/api/postmortem-action-items/${owned.id}`, c, { owner: "Sam", due_at: "2026-12-31T00:00:00Z" });
    await req("POST", `/api/postmortem-action-items/${other.id}`, c, { done: true });

    const regen = (await (await req("POST", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    // Text fields are rewritten from the timeline.
    expect(regen.summary).toContain("Post-mortem draft");
    expect(regen.root_cause).not.toBe("Bad config push");
    // Existing follow-ups keep their ids, owner, due date and done state; the
    // generated item matching one already there (case-insensitive) is not added twice.
    expect(regen.action_items.find((a) => a.id === owned.id)).toMatchObject({ owner: "Sam" });
    expect(regen.action_items.find((a) => a.id === owned.id)?.due_at).toBeTruthy();
    expect(regen.action_items.find((a) => a.id === other.id)?.done).toBeTruthy();
    expect(regen.action_items.map((a) => a.description)).toEqual([
      "Add a config lint step",
      "add a follow-up action",
      "Review the incident timeline",
    ]);
  });

  it("Regenerate replaces its own untouched suggestions instead of piling up reworded copies (#436)", async () => {
    // A model that suggests different follow-ups on every call. Each call uses
    // its own words, so none is a near-copy of another (#443 drops those).
    const A = ["", "Audit caches", "Rotate routers", "Drain queues", "Patch billing", "Tune ledgers", "Reindex search"];
    const B = ["", "Document probes", "Rehearse deploys", "Script rollbacks", "Drill failovers", "Time restarts", "Silence alarms"];
    let call = 0;
    class Rewording extends FakeSummarizer {
      override async draftPostmortem(name: string, timeline: Parameters<FakeSummarizer["draftPostmortem"]>[1]) {
        const d = await super.draftPostmortem(name, timeline);
        call++;
        return { ...d, action_items: [A[call], B[call]] };
      }
    }
    __setPostmortemSummarizer(() => new Rewording());
    const c = await cookie();
    const id = await declareAndResolve(c);
    const draft = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(draft.action_items.map((a) => a.description)).toEqual(["Audit caches", "Document probes"]);
    // A person adds their own item and owns one suggestion; the other stays untouched.
    await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      summary: draft.summary,
      action_items: [...draft.action_items.map((a) => ({ id: a.id, description: a.description })), "Plain human item"],
    });
    const owned = draft.action_items[0];
    await req("POST", `/api/postmortem-action-items/${owned.id}`, c, { owner: "Sam" });
    let human = ((await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems).action_items.find(
      (a) => a.description === "Plain human item",
    )!;
    await req("POST", `/api/postmortem-action-items/${human.id}`, c, { done: true });

    let regen: PostmortemWithItems | undefined;
    for (let i = 0; i < 3; i++) {
      regen = (await (await req("POST", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    }
    // Owned and human items stay; only the latest untouched suggestions are there.
    expect(regen!.action_items.map((a) => a.description)).toEqual([
      "Audit caches",
      "Plain human item",
      "Patch billing",
      "Drill failovers",
    ]);
    expect(regen!.action_items.find((a) => a.id === owned.id)).toMatchObject({ owner: "Sam" });
    human = regen!.action_items.find((a) => a.description === "Plain human item")!;
    expect(human.done).toBeTruthy();

    // A suggestion a person rewords becomes theirs and survives the next Regenerate.
    const mine = regen!.action_items[2];
    await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      summary: regen!.summary,
      action_items: regen!.action_items.map((a) => ({ id: a.id, description: a.id === mine.id ? "Verify it properly" : a.description })),
    });
    const again = (await (await req("POST", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(again.action_items.map((a) => a.description)).toEqual([
      "Audit caches",
      "Plain human item",
      "Verify it properly",
      "Tune ledgers",
      "Time restarts",
    ]);
  });

  it("Regenerate doesn't add a reworded twin of a follow-up people already have (#443)", async () => {
    // Like the real model: the same two topics, reworded on every call.
    const takes = [
      ["Review cache node logs and metrics to identify the trigger", "Quantify the scope and duration of the elevated error rate"],
      ["Review cache node logs and metrics from before the restart", "Measure the scope and duration of the elevated error rate"],
      ["Inspect the cache node logs and metrics before the restart", "Measure scope and duration of the elevated error rates"],
    ];
    let call = 0;
    const seen: string[][] = [];
    class Rewording extends FakeSummarizer {
      override async draftPostmortem(
        name: string,
        timeline: Parameters<FakeSummarizer["draftPostmortem"]>[1],
        opts?: Parameters<FakeSummarizer["draftPostmortem"]>[2],
      ) {
        const d = await super.draftPostmortem(name, timeline, opts);
        seen.push(opts?.alreadyCaptured ?? []);
        return { ...d, action_items: takes[Math.min(call++, takes.length - 1)] };
      }
    }
    __setPostmortemSummarizer(() => new Rewording());
    const c = await cookie();
    const id = await declareAndResolve(c);
    const draft = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(draft.action_items.map((a) => a.description)).toEqual(takes[0]);
    // One is owned and dated, the other ticked done.
    const [owned, ticked] = draft.action_items;
    await req("POST", `/api/postmortem-action-items/${owned.id}`, c, { owner: "Sam", due_at: "2030-01-01" });
    await req("POST", `/api/postmortem-action-items/${ticked.id}`, c, { done: true });

    let regen: PostmortemWithItems | undefined;
    for (let i = 0; i < 2; i++) {
      regen = (await (await req("POST", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    }
    // No twins: still the two items the team holds.
    expect(regen!.action_items.map((a) => a.description)).toEqual(takes[0]);
    // And the model was told about them, so it can suggest something new instead.
    expect(seen.at(-1)).toEqual(takes[0]);
  });

  it("regenerates the draft on POST", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    const res = await req("POST", `/api/incidents/${id}/postmortem`, c);
    expect(res.status).toBe(200);
    const pm = (await res.json()) as PostmortemWithItems;
    expect(pm.status).toBe("draft");
  });

  it("saves human edits on PUT", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    const res = await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      summary: "Human-written summary",
      impact: "Edited impact",
      root_cause: "Edited cause",
      contributing_factors: "Edited factors",
      action_items: ["Do the thing"],
    });
    expect(res.status).toBe(200);
    const pm = (await res.json()) as PostmortemWithItems;
    expect(pm.summary).toBe("Human-written summary");
    expect(pm.action_items).toHaveLength(1);
  });

  it("PUT with {id, description} rewords an item without losing its progress (#291)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    const pm = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    const item = pm.action_items[0];
    await req("POST", `/api/postmortem-action-items/${item.id}`, c, { done: true });

    // A malformed item is refused, not skipped (#419): skipping it deleted
    // that item, and a refusal loses nothing.
    const bad = await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      summary: pm.summary,
      action_items: [{ id: item.id, description: "Reworded follow-up" }, "A plain string still works", { nope: 1 }],
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_action_items" });
    const unchanged = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(unchanged.action_items.map((a) => a.description)).toEqual(pm.action_items.map((a) => a.description));

    const res = await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      summary: pm.summary,
      action_items: [{ id: item.id, description: "Reworded follow-up" }, "A plain string still works"],
    });
    expect(res.status).toBe(200);
    const after = (await res.json()) as PostmortemWithItems;
    expect(after.action_items).toHaveLength(2);
    expect(after.action_items.find((a) => a.id === item.id)).toMatchObject({ description: "Reworded follow-up", done: true });

    const long = await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      action_items: [{ id: item.id, description: "x".repeat(2_001) }],
    });
    expect(long.status).toBe(400);
  });

  it("toggles an action item and publishes", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    const pm = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;

    const toggle = await req("POST", `/api/postmortem-action-items/${pm.action_items[0].id}`, c, { done: true });
    expect(toggle.status).toBe(200);

    const pub = await req("POST", `/api/incidents/${id}/postmortem/publish`, c);
    expect(pub.status).toBe(200);

    const after = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(after.status).toBe("published");
    expect(after.action_items[0].done).toBe(true);
  });

  it("an unknown action item is a 404 whatever is changed (#391)", async () => {
    const c = await cookie();
    for (const body of [{ done: true }, { done: false }, {}, { owner: "x" }, { due_at: "2026-12-20T00:00:00Z" }]) {
      const res = await req("POST", "/api/postmortem-action-items/no-such-item", c, body);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
    const audits = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'postmortem.action_item.update' AND target_id = 'no-such-item'",
    ).first<{ n: number }>();
    expect(audits?.n).toBe(0);
  });

  it("publishing again changes nothing: same published time, one audit entry (#308)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    const first = await req("POST", `/api/incidents/${id}/postmortem/publish`, c);
    expect(await first.json()).toEqual({ ok: true });
    const before = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;

    const again = await req("POST", `/api/incidents/${id}/postmortem/publish`, c);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, already_published: true });
    const after = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(after.published_at).toBe(before.published_at);
    const audits = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'postmortem.publish' AND target_id = ?",
    ).bind(id).first<{ n: number }>();
    expect(audits?.n).toBe(1);
  });

  it("won't publish an empty post-mortem; it can still be saved, then filled in and published (#725)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    // Zero-width characters and action items alone don't count as written.
    const empty = { summary: "", impact: " \n ", root_cause: "\u200B", contributing_factors: "", action_items: ["Add an alert"] };
    expect((await req("PUT", `/api/incidents/${id}/postmortem`, c, empty)).status).toBe(200);

    const refused = await req("POST", `/api/incidents/${id}/postmortem/publish`, c);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "empty_postmortem", message: expect.stringContaining("empty") });
    const draft = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(draft).toMatchObject({ status: "draft", published_at: null });
    const audits = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'postmortem.publish' AND target_id = ?",
    ).bind(id).first<{ n: number }>();
    expect(audits?.n).toBe(0);

    // Any one section is enough.
    expect((await req("PUT", `/api/incidents/${id}/postmortem`, c, { root_cause: "Bad config push" })).status).toBe(200);
    expect((await req("POST", `/api/incidents/${id}/postmortem/publish`, c)).status).toBe(200);
  });

  it("won't publish while the incident is open, or with no post-mortem (#195)", async () => {
    const c = await cookie();
    const d = (await (await req("POST", "/api/incidents", c, { name: "Still burning" })).json()) as {
      incidentId: string;
    };
    expect((await req("POST", `/api/incidents/${d.incidentId}/postmortem/publish`, c)).status).toBe(404);
    await req("PUT", `/api/incidents/${d.incidentId}/postmortem`, c, { summary: "early notes" });
    expect((await req("POST", `/api/incidents/${d.incidentId}/postmortem/publish`, c)).status).toBe(409);
    expect((await req("POST", "/api/incidents/nope/postmortem/publish", c)).status).toBe(404);
  });

  it("won't generate a draft while the incident is open; a hand-written draft is left alone (#502)", async () => {
    const c = await cookie();
    const d = (await (await req("POST", "/api/incidents", c, { name: "Still burning" })).json()) as {
      incidentId: string;
    };
    const open = await req("POST", `/api/incidents/${d.incidentId}/postmortem`, c);
    expect(open.status).toBe(409);
    expect(await open.json()).toEqual({ error: "not_resolved" });
    // Nothing was written: no model text for the resolve draft to keep.
    expect((await req("GET", `/api/incidents/${d.incidentId}/postmortem`, c)).status).toBe(404);

    await req("PUT", `/api/incidents/${d.incidentId}/postmortem`, c, { summary: "early notes" });
    expect((await req("POST", `/api/incidents/${d.incidentId}/postmortem`, c)).status).toBe(409);
    const pm = (await (await req("GET", `/api/incidents/${d.incidentId}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(pm.summary).toBe("early notes");

    const unknown = await req("POST", "/api/incidents/INC-NOPE-1/postmortem", c);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "incident_not_found" });
  });

  it("PUT on an unknown incident is a JSON 404, not an HTML 500", async () => {
    const c = await cookie();
    const res = await req("PUT", "/api/incidents/INC-NOPE-1/postmortem", c, { summary: "orphan" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("PUT with an old updated_at is refused with changed_since and writes nothing (#711)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    const first = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    await new Promise((r) => setTimeout(r, 5));
    expect((await req("PUT", `/api/incidents/${id}/postmortem`, c, { impact: "Newer impact" })).status).toBe(200);
    const stale = await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "Old copy", updated_at: first.updated_at });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "changed_since" });
    const now = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(now.impact).toBe("Newer impact");
    expect(now.summary).not.toBe("Old copy");
    // With the current time it saves; without one it behaves as before.
    expect((await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "Fresh", updated_at: now.updated_at })).status).toBe(200);
    expect((await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "No base" })).status).toBe(200);
  });

  it("PUT on a published post-mortem says so, and oversized edits are refused", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    expect((await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "x".repeat(20_001) })).status).toBe(400);
    expect((await req("PUT", `/api/incidents/${id}/postmortem`, c, { action_items: Array(51).fill("a") })).status).toBe(400);
    expect((await req("POST", `/api/incidents/${id}/postmortem/publish`, c)).status).toBe(200);
    const res = await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "too late" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_published" });
  });

  it("PUT is refused, and not audited, when a publish lands during the save (#569)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "BASE text" });

    // The save's only batch is its write: publish right before it, after the
    // route has seen a draft.
    let published = false;
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            await new PostmortemStore(new D1Db(target)).publish(id);
            published = true;
            return target.batch(stmts);
          };
        }
        const v = Reflect.get(target, key, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`https://example.com/api/incidents/${id}/postmortem`, {
        method: "PUT",
        headers: { "content-type": "application/json", Cookie: c },
        body: JSON.stringify({ summary: "Edited at the last moment" }),
      }),
      { ...env, DB } as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(published).toBe(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_published" });

    const pm = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(pm).toMatchObject({ status: "published", summary: "BASE text" });
    const audits = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'postmortem.save' AND target_id = ?",
    ).bind(id).first<{ n: number }>();
    expect(audits?.n).toBe(1); // the BASE save only
  });

  it("404s when no post-mortem exists", async () => {
    const c = await cookie();
    expect((await req("GET", "/api/incidents/nope/postmortem", c)).status).toBe(404);
  });
  it("refuses a PUT whose body is not a JSON object, and leaves the draft alone (#428)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "Keep me", action_items: ["Owned work"] });
    const before = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    const item = before.action_items[0];
    await req("POST", `/api/postmortem-action-items/${item.id}`, c, { owner: "Sam", due_at: "2026-12-31T00:00:00Z" });
    for (const raw of ["{bad", "[]", "null", '"text"']) {
      const res = await SELF.fetch(`https://example.com/api/incidents/${id}/postmortem`, {
        method: "PUT",
        headers: { "content-type": "application/json", Cookie: c },
        body: raw,
      });
      expect(res.status, raw).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_json" });
    }
    const after = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(after.summary).toBe("Keep me");
    expect(after.action_items).toHaveLength(1);
    expect(after.action_items[0].owner).toBe("Sam");
  });

  it("a PUT that leaves out or nulls a field keeps it, and its follow-ups (#501)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    await req("PUT", `/api/incidents/${id}/postmortem`, c, {
      summary: "S", impact: "I", root_cause: "R", contributing_factors: "C",
      action_items: ["Owned work", "Other work"],
    });
    const before = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    const item = before.action_items.find((a) => a.description === "Owned work")!;
    await req("POST", `/api/postmortem-action-items/${item.id}`, c, { owner: "Sam", due_at: "2026-12-31T00:00:00Z" });
    await req("POST", `/api/postmortem-action-items/${item.id}`, c, { done: true });

    for (const body of [{ summary: "S (edited)" }, { summary: "S (edited)", impact: null, action_items: null }, {}]) {
      const res = await req("PUT", `/api/incidents/${id}/postmortem`, c, body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      const pm = (await res.json()) as PostmortemWithItems;
      expect(pm).toMatchObject({ summary: "S (edited)", impact: "I", root_cause: "R", contributing_factors: "C" });
      expect(pm.action_items.map((a) => a.description).sort()).toEqual(["Other work", "Owned work"]);
      expect(pm.action_items.find((a) => a.id === item.id)).toMatchObject({ owner: "Sam", done: true });
      expect(pm.action_items.find((a) => a.id === item.id)?.due_at).toBe("2026-12-31T00:00:00.000Z");
    }

    // Only an explicit "" clears a field, and an explicit [] clears the list.
    const cleared = (await (
      await req("PUT", `/api/incidents/${id}/postmortem`, c, { impact: "", action_items: [] })
    ).json()) as PostmortemWithItems;
    expect(cleared).toMatchObject({ summary: "S (edited)", impact: "", root_cause: "R" });
    expect(cleared.action_items).toEqual([]);
  });

  it("a broken action-item POST does not reopen a done item (#428)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "s", action_items: ["Finish it"] });
    const pm = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    const itemId = pm.action_items[0].id;
    await req("POST", `/api/postmortem-action-items/${itemId}`, c, { done: true });
    const res = await SELF.fetch(`https://example.com/api/postmortem-action-items/${itemId}`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: c },
      body: "{done: tru",
    });
    expect(res.status).toBe(400);
    const after = (await (await req("GET", `/api/incidents/${id}/postmortem`, c)).json()) as PostmortemWithItems;
    expect(after.action_items[0].done).toBeTruthy();
  });

  it("a force closed incident gets no post-mortem: generate, save and publish are 409 (#633)", async () => {
    const c = await cookie();
    const id = await declareAndResolve(c);
    await req("PUT", `/api/incidents/${id}/postmortem`, c, { summary: "s" });
    await new D1Db(env.DB).run(
      "UPDATE incidents SET force_closed_at = ?, force_closed_by = 'U1', force_close_reason = 'not_real' WHERE id = ?",
      [new Date().toISOString(), id],
    );
    for (const [m, path, body] of [
      ["POST", `/api/incidents/${id}/postmortem`, undefined],
      ["PUT", `/api/incidents/${id}/postmortem`, { summary: "x" }],
      ["POST", `/api/incidents/${id}/postmortem/publish`, undefined],
    ] as const) {
      const res = await req(m, path, c, body);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "force_closed" });
    }
  });
});
