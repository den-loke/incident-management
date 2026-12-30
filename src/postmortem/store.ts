import type { Db } from "../status/sink";
import { visibleText } from "../incidents/visibleText";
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
  source: string | null;
}

/** Why an empty post-mortem isn't published; the web and Slack both say this (#725). */
export const EMPTY_POSTMORTEM_MESSAGE =
  "This post-mortem is empty, so it wasn't published. Publishing is final: write at least a summary first.";

/**
 * True when none of the four sections has anything a reader can see (#725).
 * Action items don't count: a list of follow-ups doesn't say what happened.
 */
export function isEmptyPostmortem(
  pm: Pick<Postmortem, "summary" | "impact" | "root_cause" | "contributing_factors">,
): boolean {
  return ![pm.summary, pm.impact, pm.root_cause, pm.contributing_factors].some((t) => visibleText(t));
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
   * or, failing that, when its description is unchanged (#275). The fields
   * and the item list are written in one transaction, so concurrent saves are
   * last-writer-wins on the whole draft (#334). Returns what is stored now,
   * whether or not this draft was written; a caller that must know uses
   * `trySaveDraft`.
   */
  async saveDraft(
    incidentId: string,
    draft: PostmortemDraft,
  ): Promise<PostmortemWithItems> {
    return (await this.trySaveDraft(incidentId, draft)).pm;
  }

  /**
   * `saveDraft`, also saying whether the draft was written. `saved` is false
   * when the post-mortem was already published, including by a publish that
   * landed while this save was under way (#569).
   */
  async trySaveDraft(
    incidentId: string,
    draft: PostmortemDraft,
    /**
     * The `updated_at` the edit started from (#711). When given and the stored
     * draft has changed since, nothing is written and `stale` is true. The
     * check is part of the write, so a save landing in between is caught too.
     */
    baseUpdatedAt?: string,
  ): Promise<{ saved: boolean; stale?: boolean; pm: PostmortemWithItems }> {
    const existing = await this.get(incidentId);
    if (existing?.status === "published") return { saved: false, pm: existing };
    if (existing && baseUpdatedAt !== undefined && existing.updated_at !== baseUpdatedAt) {
      return { saved: false, stale: true, pm: existing };
    }

    // A guarded save is told apart from another save by its stamp, so the stamp
    // must be this save's alone: three random digits past the millisecond keep
    // two saves in the same millisecond from sharing one (#750). Still an ISO
    // time, and only ever compared for equality.
    const guarded = !!existing && baseUpdatedAt !== undefined;
    const now = guarded
      ? nowIso().replace("Z", `${String(Math.floor(Math.random() * 1000)).padStart(3, "0")}Z`)
      : nowIso();
    // Remember each existing item's state so an edit doesn't wipe it. Read
    // outside the write below; a stale read can only cost a pairing, never
    // mix two saves' lists.
    const prior: PriorItem[] = existing
      ? await this.db.all<PriorItem>(
          "SELECT id, description, owner, owner_slack_id, due_at, done, jira_key, nudge_count, last_nudged_at, source FROM postmortem_action_items WHERE postmortem_id = ?",
          [existing.id],
        )
      : [];

    const wanted = draft.action_items
      .map((a) => (typeof a === "string" ? { description: a } : a))
      // A follow-up of only zero-width characters is blank on screen and would
      // export as an empty ticket, so it is dropped like a blank one (#493).
      .map((a) => ({ id: a.id, description: visibleText(a.description), ai: "source" in a && a.source === "ai" }))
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
      const p = [...free.values()].find((x) => visibleText(x.description) === a.description);
      if (p) free.delete(p.id);
      match[i] = p;
    });

    // One transaction for the whole draft (#334): two people saving at once
    // each replace the fields AND the item list atomically, so the last save
    // wins whole and the list is never a mix of both. Statements resolve the
    // post-mortem by incident id and skip a published one, so a concurrent
    // create or publish can't fail or reopen it.
    // With a base time, the upsert only writes if the stored draft still has it
    // (#711); the item statements then follow only if it did write (its
    // updated_at is now this save's `now`).
    const guard = guarded;
    const wrote = guard ? " AND p.updated_at = ?" : "";
    const wroteArg = guard ? [now] : [];
    const stmts: { sql: string; params: unknown[] }[] = [
      {
        sql: `INSERT INTO postmortems
                (id, incident_id, status, summary, impact, root_cause, contributing_factors, created_at, updated_at)
              VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?)
              ON CONFLICT(incident_id) DO UPDATE SET summary = excluded.summary,
                impact = excluded.impact, root_cause = excluded.root_cause,
                contributing_factors = excluded.contributing_factors, updated_at = excluded.updated_at
              WHERE postmortems.status <> 'published'${guard ? " AND postmortems.updated_at = ?" : ""}`,
        params: [
          uid("pm"), incidentId, draft.summary, draft.impact, draft.root_cause, draft.contributing_factors, now, now,
          ...(guard ? [baseUpdatedAt] : []),
        ],
      },
      {
        sql: `DELETE FROM postmortem_action_items WHERE postmortem_id =
                (SELECT p.id FROM postmortems p WHERE p.incident_id = ? AND p.status <> 'published'${wrote})`,
        params: [incidentId, ...wroteArg],
      },
    ];
    for (const [i, a] of wanted.entries()) {
      const k = match[i];
      // A model suggestion stays "ai" until a person rewords it (#436); an
      // item a person adds or edits is theirs, so Regenerate never drops it.
      const source = a.ai || (k?.source === "ai" && visibleText(k.description) === a.description) ? "ai" : null;
      stmts.push({
        sql: `INSERT INTO postmortem_action_items
                (id, postmortem_id, description, owner, done, created_at, owner_slack_id, due_at, jira_key, nudge_count, last_nudged_at, source)
              SELECT ?, p.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                FROM postmortems p WHERE p.incident_id = ? AND p.status <> 'published'${wrote}`,
        params: [
          k?.id ?? uid("ai"), a.description, k?.owner ?? null, k?.done ?? 0, now,
          k?.owner_slack_id ?? null, k?.due_at ?? null, k?.jira_key ?? null,
          k?.nudge_count ?? 0, k?.last_nudged_at ?? null, source, incidentId, ...wroteArg,
        ],
      });
    }
    // The upsert changes no row when the post-mortem is published. Judge by
    // that, not by the status read back: a publish just after this write is
    // fine, the edit is in it.
    const [upserted] = await this.db.batch(stmts);

    const pm = (await this.get(incidentId))!;
    if (guard && upserted === 0 && pm.status !== "published") return { saved: false, stale: true, pm };
    return { saved: upserted > 0, pm };
  }

  /** Whether an action item with this id exists (#391). */
  async actionItemExists(itemId: string): Promise<boolean> {
    return !!(await this.db.get("SELECT id FROM postmortem_action_items WHERE id = ?", [itemId]));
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
