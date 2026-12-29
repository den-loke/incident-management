/// <reference types="@cloudflare/workers-types" />
// Post-incident flow — a READ-ONLY view of the FIXED post-incident checklist for
// one incident. See ROADMAP → "Post-incident flow (surface the fixed checklist)".
//
// incident.io lets you BUILD a post-incident checklist. Ours is hard-coded
// (single-tenant stance) — so this only *surfaces* the state of that fixed flow,
// derived from existing data (incident status + post-mortem + action items).
// No new table, no builder, no writes.

import type { Db } from "../status/sink";
import { PostmortemStore, isEmptyPostmortem } from "../postmortem/store";
import type { IncidentStatus } from "../status/types";

export type ChecklistState = "done" | "pending" | "blocked";

export interface ChecklistItem {
  key: string;
  label: string;
  state: ChecklistState;
  detail: string;
}

export interface PostIncidentFlow {
  incident_id: string;
  complete: boolean; // every step done
  items: ChecklistItem[];
}

/**
 * Derive the fixed post-incident checklist for an incident. Steps, in order:
 *   1. Incident resolved
 *   2. Post-mortem drafted
 *   3. Action items captured
 *   4. Action items filed (exported to the tracker) — n/a if none captured
 *   5. Post-mortem published
 * A step is `pending` until its predecessor is `done`; `blocked` is not used yet
 * (reserved) — everything is done/pending. `n/a` steps count as done so the flow
 * can complete. Filing is n/a when there are no action items, for a drill (drill
 * items are never exported, #317), and when no tracker is connected (#344).
 */
export async function buildPostIncidentFlow(
  db: Db,
  incidentId: string,
  incidentStatus: IncidentStatus,
  opts: { trackerConfigured?: boolean } = {},
): Promise<PostIncidentFlow> {
  const pm = await new PostmortemStore(db).get(incidentId);
  const items = pm?.action_items ?? [];
  const drill = (await db.get<{ is_drill: number | null }>("SELECT is_drill FROM incidents WHERE id = ?", [incidentId]))?.is_drill === 1;
  const trackerConfigured = opts.trackerConfigured ?? true;

  const resolved = incidentStatus === "resolved";
  // A draft with nothing written isn't drafted yet, and can't be published (#725).
  const empty = pm !== null && pm.status !== "published" && isEmptyPostmortem(pm);
  const drafted = pm !== null && !empty;
  const captured = items.length > 0;
  const anyItems = captured;
  const allFiled = anyItems && items.every((i) => i.jira_key !== null && i.jira_key !== "");
  const published = pm?.status === "published";

  const done = (b: boolean): ChecklistState => (b ? "done" : "pending");

  // n/a (no items, a drill, or no tracker) counts as done so the flow can complete.
  function filedStep(): ChecklistItem {
    const base = { key: "filed", label: "Action items filed to the tracker" };
    if (!anyItems) return { ...base, state: "done", detail: "No action items to file." };
    if (allFiled) return { ...base, state: "done", detail: "All action items exported to the tracker." };
    if (drill) return { ...base, state: "done", detail: "Not applicable: a drill's action items are never filed to the tracker." };
    if (!trackerConfigured) return { ...base, state: "done", detail: "Not applicable: no tracker is connected, so action items stay here." };
    const unfiled = items.filter((i) => !i.jira_key).length;
    return {
      ...base,
      state: "pending",
      detail: published ? `${unfiled} not filed: the export on publish did not reach the tracker.` : `${unfiled} not yet filed (files on publish).`,
    };
  }

  const checklist: ChecklistItem[] = [
    {
      key: "resolved",
      label: "Incident resolved",
      state: done(resolved),
      detail: resolved ? await signoffDetail(db, incidentId) : "Not yet resolved.",
    },
    {
      key: "drafted",
      label: "Post-mortem drafted",
      state: done(drafted),
      detail: drafted ? "Drafted; editable in the web UI. Resolving keeps what is already written." : empty ? "The draft is empty. Write at least a summary before publishing." : "Drafts on resolve.",
    },
    {
      key: "action_items",
      label: "Action items captured",
      state: done(captured),
      detail: captured ? `${items.length} action item(s).` : "No action items captured.",
    },
    filedStep(),
    {
      key: "published",
      label: "Post-mortem published",
      state: done(published),
      detail: published ? "Published." : "Still a draft.",
    },
  ];

  return {
    incident_id: incidentId,
    complete: checklist.every((c) => c.state === "done"),
    items: checklist,
  };
}

/**
 * "Resolved via the two-person sign-off" plus who signed off, when the confirmed
 * request is on record (#378). Names come from the cached Slack directory; an
 * unknown id is shown as is. Falls back to the plain line (an older incident, or
 * one resolved another way).
 */
async function signoffDetail(db: Db, incidentId: string): Promise<string> {
  const plain = "Resolved via the two-person sign-off.";
  try {
    const req = await db.get<{ requested_by: string; confirmed_by: string | null }>(
      "SELECT requested_by, confirmed_by FROM incident_resolution_requests WHERE incident_id = ? AND confirmed_at IS NOT NULL",
      [incidentId],
    );
    if (!req?.confirmed_by) return plain;
    const name = async (actor: string): Promise<string> => {
      const id = actor.replace(/^web:/, "");
      const row = await db.get<{ display_name: string }>("SELECT display_name FROM slack_users WHERE slack_user_id = ?", [id]);
      return row?.display_name ?? id;
    };
    return `Resolved via the two-person sign-off: requested by ${await name(req.requested_by)}, confirmed by ${await name(req.confirmed_by)}.`;
  } catch {
    return plain;
  }
}
