import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D1Db } from "../src/status/d1";
import { PostmortemStore } from "../src/postmortem/store";
import type { PostmortemDraft } from "../src/postmortem/types";

const draft = (over: Partial<PostmortemDraft> = {}): PostmortemDraft => ({
  summary: "Checkout was down for 30m.",
  impact: "~20% of checkouts failed.",
  root_cause: "Bad deploy shipped a null-deref.",
  contributing_factors: "No canary; alert was slow.",
  action_items: ["Add canary deploys", "Tighten checkout alarm"],
  ...over,
});

async function seedIncident(id: string) {
  await env.DB.prepare(
    "INSERT INTO incidents (id, name, status, created_at, resolved_at) VALUES (?, ?, 'resolved', ?, ?)",
  )
    .bind(id, "Checkout 500s", "2026-09-02T01:00:00Z", "2026-09-02T01:30:00Z")
    .run();
}

describe("PostmortemStore", () => {
  let store: PostmortemStore;

  beforeEach(async () => {
    store = new PostmortemStore(new D1Db(env.DB));
    await seedIncident("inc_pm");
  });
  afterEach(async () => {
    await env.DB.prepare("DELETE FROM postmortem_action_items").run();
    await env.DB.prepare("DELETE FROM postmortems").run();
    await env.DB.prepare("DELETE FROM incidents").run();
  });

  it("returns null when no post-mortem exists", async () => {
    expect(await store.get("inc_pm")).toBeNull();
  });

  it("creates a draft with action items", async () => {
    const pm = await store.saveDraft("inc_pm", draft());
    expect(pm.status).toBe("draft");
    expect(pm.summary).toContain("Checkout was down");
    expect(pm.action_items).toHaveLength(2);
    expect(pm.action_items[0].done).toBe(false);
  });

  it("overwrites the draft and replaces action items on re-save", async () => {
    await store.saveDraft("inc_pm", draft());
    const pm = await store.saveDraft(
      "inc_pm",
      draft({ summary: "Rewritten", action_items: ["Only one now"] }),
    );
    expect(pm.summary).toBe("Rewritten");
    expect(pm.action_items).toHaveLength(1);
    expect(pm.action_items[0].description).toBe("Only one now");
  });

  it("concurrent saves are last-writer-wins on the whole draft, never a mixed list (#334)", async () => {
    await store.saveDraft("inc_pm", draft({ action_items: ["old one"] }));
    for (let trial = 0; trial < 5; trial++) {
      const writers = ["E", "S", "M"].map((w) =>
        draft({ summary: `${w}${trial} summary`, action_items: [`${w}${trial} one`, `${w}${trial} two`, `${w}${trial} three`] }),
      );
      await Promise.all(writers.map((d) => store.saveDraft("inc_pm", d)));
      const pm = (await store.get("inc_pm"))!;
      const winner = pm.summary.slice(0, pm.summary.indexOf(" "));
      expect(pm.action_items.map((a) => a.description).sort()).toEqual(
        [`${winner} one`, `${winner} three`, `${winner} two`],
      );
    }
  });

  it("concurrent first saves create one post-mortem without failing (#334)", async () => {
    const results = await Promise.all([
      store.saveDraft("inc_pm", draft({ summary: "A", action_items: ["A1"] })),
      store.saveDraft("inc_pm", draft({ summary: "B", action_items: ["B1"] })),
    ]);
    expect(results.every((r) => r.incident_id === "inc_pm")).toBe(true);
    const pm = (await store.get("inc_pm"))!;
    expect(pm.action_items.map((a) => a.description)).toEqual([`${pm.summary}1`]);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM postmortems WHERE incident_id = ?").bind("inc_pm").first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("a save never touches a published post-mortem's items", async () => {
    await store.saveDraft("inc_pm", draft({ action_items: ["keep me"] }));
    await store.publish("inc_pm");
    await store.saveDraft("inc_pm", draft({ summary: "changed", action_items: ["new"] }));
    const pm = (await store.get("inc_pm"))!;
    expect(pm.summary).toContain("Checkout was down");
    expect(pm.action_items.map((a) => a.description)).toEqual(["keep me"]);
  });

  it("skips blank action-item descriptions", async () => {
    const pm = await store.saveDraft(
      "inc_pm",
      draft({ action_items: ["Real", "   ", ""] }),
    );
    expect(pm.action_items).toHaveLength(1);
  });

  it("skips follow-ups made only of zero-width characters, and trims invisible padding (#493)", async () => {
    const pm = await store.saveDraft(
      "inc_pm",
      draft({ action_items: ["\u200B", "\u200B\u200D", "\u2060 \uFEFF", "\u200BReal item A\u200B", { description: "Real item B" }] }),
    );
    expect(pm.action_items.map((a) => a.description)).toEqual(["Real item A", "Real item B"]);
  });

  it("keeps owner, due date, done state and id when an item is reworded by id (#291)", async () => {
    const first = await store.saveDraft("inc_pm", draft());
    const [a, b] = first.action_items;
    await store.setActionItemOwnerDue(a.id, { owner: "Eddie", owner_slack_id: "U1", due_at: "2026-12-20" });
    await store.setActionItemDone(a.id, true);
    await store.setActionItemJiraKey(a.id, "OPS-1");

    const pm = await store.saveDraft(
      "inc_pm",
      draft({
        action_items: [
          { id: a.id, description: "Add canary deploys to the checkout service" },
          { id: b.id, description: b.description },
          { description: "Brand new item" },
        ],
      }),
    );
    expect(pm.action_items).toHaveLength(3);
    const reworded = pm.action_items.find((x) => x.id === a.id)!;
    expect(reworded).toMatchObject({
      description: "Add canary deploys to the checkout service",
      owner: "Eddie",
      owner_slack_id: "U1",
      due_at: "2026-12-20",
      done: true,
      jira_key: "OPS-1",
    });
    const fresh = pm.action_items.find((x) => x.description === "Brand new item")!;
    expect(fresh).toMatchObject({ owner: null, due_at: null, done: false });
    expect([a.id, b.id]).not.toContain(fresh.id);
  });

  it("an id wins over a text match, and an unknown id is treated as a new item", async () => {
    const first = await store.saveDraft("inc_pm", draft());
    const [a, b] = first.action_items;
    await store.setActionItemOwnerDue(a.id, { owner: "Eddie" });
    await store.setActionItemOwnerDue(b.id, { owner: "Sammy" });

    // Swap the two texts: each id keeps its own owner. A foreign id gets no state.
    const pm = await store.saveDraft(
      "inc_pm",
      draft({
        action_items: [
          { id: "ai_from_elsewhere", description: "Unrelated" },
          { id: b.id, description: a.description },
          { id: a.id, description: b.description },
        ],
      }),
    );
    expect(pm.action_items.find((x) => x.id === a.id)).toMatchObject({ description: b.description, owner: "Eddie" });
    expect(pm.action_items.find((x) => x.id === b.id)).toMatchObject({ description: a.description, owner: "Sammy" });
    const other = pm.action_items.find((x) => x.description === "Unrelated")!;
    expect(other.owner).toBeNull();
    expect(other.id).not.toBe("ai_from_elsewhere");
  });

  it("plain strings still keep state when the text is unchanged", async () => {
    const first = await store.saveDraft("inc_pm", draft());
    await store.setActionItemOwnerDue(first.action_items[1].id, { owner: "Mandy" });
    const pm = await store.saveDraft("inc_pm", draft({ action_items: ["Tighten checkout alarm", "Something else"] }));
    expect(pm.action_items.find((x) => x.description === "Tighten checkout alarm")).toMatchObject({
      id: first.action_items[1].id,
      owner: "Mandy",
    });
  });

  it("toggles an action item done", async () => {
    const pm = await store.saveDraft("inc_pm", draft());
    await store.setActionItemDone(pm.action_items[0].id, true);
    const after = await store.get("inc_pm");
    expect(after?.action_items[0].done).toBe(true);
  });

  it("publishes and then refuses to overwrite the published post-mortem", async () => {
    await store.saveDraft("inc_pm", draft());
    await store.publish("inc_pm");
    const published = await store.get("inc_pm");
    expect(published?.status).toBe("published");
    expect(published?.published_at).not.toBeNull();

    // saveDraft must be a no-op on a published post-mortem
    const after = await store.saveDraft("inc_pm", draft({ summary: "SHOULD NOT APPLY" }));
    expect(after.summary).not.toBe("SHOULD NOT APPLY");
    expect(after.status).toBe("published");
  });

  it("says whether the draft was written, also when a publish lands mid-save (#569)", async () => {
    expect((await store.trySaveDraft("inc_pm", draft())).saved).toBe(true);
    // An unchanged re-save is still a save.
    expect((await store.trySaveDraft("inc_pm", draft())).saved).toBe(true);

    // The publish lands between saveDraft's status check and its write.
    class PublishBeforeWrite extends D1Db {
      async batch(stmts: { sql: string; params?: unknown[] }[]) {
        await store.publish("inc_pm");
        return super.batch(stmts);
      }
    }
    const late = await new PostmortemStore(new PublishBeforeWrite(env.DB)).trySaveDraft("inc_pm", draft({ summary: "LOST", action_items: [] }));
    expect(late.saved).toBe(false);
    expect(late.pm).toMatchObject({ status: "published", summary: draft().summary });
    expect(late.pm.action_items).toHaveLength(2);

    expect((await store.trySaveDraft("inc_pm", draft({ summary: "LATER" }))).saved).toBe(false);
  });

  it("a publish just after the write still counts as saved: the edit is in it (#569)", async () => {
    await store.saveDraft("inc_pm", draft());
    class PublishAfterWrite extends D1Db {
      async batch(stmts: { sql: string; params?: unknown[] }[]) {
        const changed = await super.batch(stmts);
        await store.publish("inc_pm");
        return changed;
      }
    }
    const r = await new PostmortemStore(new PublishAfterWrite(env.DB)).trySaveDraft("inc_pm", draft({ summary: "Made it" }));
    expect(r.saved).toBe(true);
    expect(r.pm).toMatchObject({ status: "published", summary: "Made it" });
  });
  describe("saves based on an old copy (#711)", () => {
    const tick = () => new Promise((r) => setTimeout(r, 5));

    it("refuses a save whose base is older than the stored draft and changes nothing", async () => {
      const first = await store.saveDraft("inc_pm", draft());
      await tick();
      await store.saveDraft("inc_pm", draft({ impact: "Newer impact", action_items: ["Add canary deploys", "Tighten checkout alarm", "Third"] }));
      const r = await store.trySaveDraft("inc_pm", draft({ summary: "Reworded" }), first.updated_at);
      expect(r).toMatchObject({ saved: false, stale: true });
      const now = await store.get("inc_pm");
      expect(now?.summary).toContain("Checkout was down");
      expect(now?.impact).toBe("Newer impact");
      expect(now?.action_items).toHaveLength(3);
    });

    it("saves when the base is the stored time, and without a base as before", async () => {
      const first = await store.saveDraft("inc_pm", draft());
      await tick();
      const ok = await store.trySaveDraft("inc_pm", draft({ summary: "A" }), first.updated_at);
      expect(ok.saved).toBe(true);
      expect(ok.stale).toBeUndefined();
      await tick();
      const noBase = await store.trySaveDraft("inc_pm", draft({ summary: "B" }));
      expect(noBase.saved).toBe(true);
      expect((await store.get("inc_pm"))?.summary).toBe("B");
    });

    it("a save landing between the check and the write is caught and writes nothing", async () => {
      const first = await store.saveDraft("inc_pm", draft());
      await tick();
      class SaveBeforeWrite extends D1Db {
        async batch(stmts: { sql: string; params?: unknown[] }[]) {
          await store.saveDraft("inc_pm", draft({ impact: "Someone else", action_items: ["Only theirs"] }));
          return super.batch(stmts);
        }
      }
      const r = await new PostmortemStore(new SaveBeforeWrite(env.DB)).trySaveDraft("inc_pm", draft({ summary: "Mine" }), first.updated_at);
      expect(r).toMatchObject({ saved: false, stale: true });
      const now = await store.get("inc_pm");
      expect(now?.impact).toBe("Someone else");
      expect(now?.action_items.map((a) => a.description)).toEqual(["Only theirs"]);
    });

    it("a refused save leaves the other person's follow-ups alone even in the same millisecond (#750)", async () => {
      const first = await store.saveDraft("inc_pm", draft({ action_items: ["Mine 1", "Mine 2"] }));
      await tick();
      class SaveBeforeWrite extends D1Db {
        async batch(stmts: { sql: string; params?: unknown[] }[]) {
          await store.trySaveDraft("inc_pm", draft({ impact: "Someone else", action_items: ["Only theirs"] }), first.updated_at);
          return super.batch(stmts);
        }
      }
      // Freeze the clock so both saves get the same millisecond.
      const fixed = new Date().toISOString();
      const toIso = vi.spyOn(Date.prototype, "toISOString").mockReturnValue(fixed);
      try {
        const r = await new PostmortemStore(new SaveBeforeWrite(env.DB)).trySaveDraft("inc_pm", draft({ summary: "Mine" }), first.updated_at);
        expect(r).toMatchObject({ saved: false, stale: true });
      } finally {
        toIso.mockRestore();
      }
      const now = await store.get("inc_pm");
      expect(now?.impact).toBe("Someone else");
      expect(now?.action_items.map((a) => a.description)).toEqual(["Only theirs"]);
    });
  });
});
