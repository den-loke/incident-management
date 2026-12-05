import type { Db } from "../status/sink";
import type {
  ActionItem,
  Postmortem,
  PostmortemDraft,
  PostmortemStatus,
  PostmortemWithItems,
} from "./types";

function nowIso(): string {
  return new Date().toISOString();
}
function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

// D1 stores booleans as 0/1; normalize on read.
function rowToItem(r: ActionItem & { done: number | boolean }): ActionItem {
  return { ...r, done: !!r.done };
}

interface PriorItem {
  id: string;
  description: string;
  owner: string | null;
  owner_slack_id: string | null;
  due_at: string | null;
  done: number;
  jira_key: string | null;
  nudge_count: number;
  last_nudged_at: string | null;
}

/**
 * Post-mortem persistence over the Db port (unit-testable against FakeDb, real
 * D1 in the Worker). One post-mortem per incident. See ROADMAP.md.
 */
export class PostmortemStore {
  constructor(private readonly db: Db) {}

  async get(incidentId: string): Promise<PostmortemWithItems | null> {
    const pm = await this.db.get<Postmortem>(
      "SELECT * FROM postmortems WHERE incident_id = ?",
      [incidentId],
    );
    if (!pm) return null;
    const items = await this.db.all<ActionItem & { done: number }>(
      "SELECT * FROM postmortem_action_items WHERE postmortem_id = ? ORDER BY created_at",
      [pm.id],
    );
    return { ...pm, action_items: items.map(rowToItem) };
  }

  /**
   * Create the post-mortem for an incident if absent, or overwrite its draft
   * fields (used by the auto-draft on resolve, and by regenerate). Never
   * overwrites a published post-mortem. Replaces action items with the draft's.
   * An item keeps its id, owner, due date, progress, Jira key and nudge history
   * when the draft names it by id (the editor does, so rewording is safe, #291)
   * or, failing that, when its description is unchanged (#275).
   */
  async saveDraft(
    incidentId: string,
    draft: PostmortemDraft,
  ): Promise<PostmortemWithItems> {
    const existing = await this.get(incidentId);
    if (existing?.status === "published") return existing;

    const id = existing?.id ?? uid("pm");
    const now = nowIso();
    let prior: PriorItem[] = [];

    if (existing) {
      await this.db.run(
        `UPDATE postmortems SET summary = ?, impact = ?, root_cause = ?,
           contributing_factors = ?, updated_at = ? WHERE id = ?`,
        [draft.summary, draft.impact, draft.root_cause, draft.contributing_factors, now, id],
      );
      // Items are replaced wholesale; remember each one's state so an edit
      // doesn't wipe it.
      prior = await this.db.all<PriorItem>(
        "SELECT id, description, owner, owner_slack_id, due_at, done, jira_key, nudge_count, last_nudged_at FROM postmortem_action_items WHERE postmortem_id = ?",
        [id],
      );
      await this.db.run(
        "DELETE FROM postmortem_action_items WHERE postmortem_id = ?",
        [id],
      );
    } else {
      await this.db.run(
        `INSERT INTO postmortems
           (id, incident_id, status, summary, impact, root_cause, contributing_factors, created_at, updated_at)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
        [id, incidentId, draft.summary, draft.impact, draft.root_cause, draft.contributing_factors, now, now],
      );
    }

    const wanted = draft.action_items
      .map((a) => (typeof a === "string" ? { description: a } : a))
      .map((a) => ({ id: a.id, description: a.description.trim() }))
      .filter((a) => a.description);
    // Pair by id first, so an id-less item with the same text can't take the
    // state of an item the editor named explicitly; then by exact description.
    const free = new Map(prior.map((p) => [p.id, p]));
    const match: (PriorItem | undefined)[] = wanted.map((a) => {
      const p = a.id ? free.get(a.id) : undefined;
      if (p) free.delete(p.id);
      return p;
    });
    wanted.forEach((a, i) => {
      if (match[i]) return;
      const p = [...free.values()].find((x) => x.description.trim() === a.description);
      if (p) free.delete(p.id);
      match[i] = p;
    });

    for (const [i, a] of wanted.entries()) {
      const k = match[i];
      await this.db.run(
        `INSERT INTO postmortem_action_items
           (id, postmortem_id, description, owner, done, created_at, owner_slack_id, due_at, jira_key, nudge_count, last_nudged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          k?.id ?? uid("ai"), id, a.description, k?.owner ?? null, k?.done ?? 0, now,
          k?.owner_slack_id ?? null, k?.due_at ?? null, k?.jira_key ?? null,
          k?.nudge_count ?? 0, k?.last_nudged_at ?? null,
        ],
      );
    }

    return (await this.get(incidentId))!;
  }

  /** Toggle / set an action item's done state. */
  async setActionItemDone(itemId: string, done: boolean): Promise<void> {
    await this.db.run(
      "UPDATE postmortem_action_items SET done = ? WHERE id = ?",
      [done ? 1 : 0, itemId],
    );
  }

  /**
   * Set an item's owner and/or due date (#275). Only the keys present change;
   * null clears. Changing the due date or owner re-arms overdue nudges.
   */
  async setActionItemOwnerDue(
    itemId: string,
    patch: { owner?: string | null; owner_slack_id?: string | null; due_at?: string | null },
  ): Promise<boolean> {
    const exists = await this.db.get("SELECT id FROM postmortem_action_items WHERE id = ?", [itemId]);
    if (!exists) return false;
    const sets: string[] = [];
    const args: unknown[] = [];
    for (const k of ["owner", "owner_slack_id", "due_at"] as const) {
      if (k in patch) {
        sets.push(`${k} = ?`);
        args.push(patch[k] ?? null);
      }
    }
    if (!sets.length) return true;
    if ("due_at" in patch || "owner_slack_id" in patch) sets.push("nudge_count = 0", "last_nudged_at = NULL");
    await this.db.run(`UPDATE postmortem_action_items SET ${sets.join(", ")} WHERE id = ?`, [...args, itemId]);
    return true;
  }

  /** Record the exported Jira issue key on an action item. */
  async setActionItemJiraKey(itemId: string, jiraKey: string): Promise<void> {
    await this.db.run(
      "UPDATE postmortem_action_items SET jira_key = ? WHERE id = ?",
      [jiraKey, itemId],
    );
  }

  /** Mark a post-mortem published (finalized). */
  async publish(incidentId: string): Promise<void> {
    const now = nowIso();
    // Only a draft is published: a repeat call never moves published_at (#308).
    await this.db.run(
      "UPDATE postmortems SET status = ?, published_at = ?, updated_at = ? WHERE incident_id = ? AND status <> ?",
      ["published" as PostmortemStatus, now, now, incidentId, "published" as PostmortemStatus],
    );
  }
}
