/// <reference types="@cloudflare/workers-types" />
// Post-mortems, their action items, and the post-incident checklist.
import { recordAudit } from "../../audit/log";
import type { IncidentStatus } from "../../status/types";
import { D1Db } from "../../status/d1";
import { EMPTY_POSTMORTEM_MESSAGE, PostmortemStore, isEmptyPostmortem } from "../../postmortem/store";
import { generatePostmortemDraft } from "../../postmortem/service";
import { buildPostIncidentFlow } from "../../postmortem/postIncidentFlow";
import { buildIssueTracker } from "../../clients/jira";
import { Body, refuse, pathParam } from "../validate";
import { json } from "../respond";
import { parseTimeStrict } from "../../incidents/facts";
import { authed, type Route } from "../router";

// Post-mortem edit limits (keeps one request from storing megabytes).
const PM_FIELD_MAX = 20_000;
const PM_ITEMS_MAX = 50;
const PM_ITEM_MAX = 2_000;

/** A post-mortem action item from a request body: a string, or {id?, description}. */
function pmItem(v: unknown): { id?: string; description: string } | null {
  if (typeof v === "string") return { description: v };
  if (v && typeof v === "object" && typeof (v as { description?: unknown }).description === "string") {
    const o = v as { id?: unknown; description: string };
    return { id: typeof o.id === "string" ? o.id : undefined, description: o.description };
  }
  return null;
}
const isPmItem = (v: unknown): v is unknown => pmItem(v) !== null;

/** A force closed incident gets no post-mortem (#557, #573): generate, save and publish are refused (#633). */
async function isForceClosed(db: D1Db, incidentId: string): Promise<boolean> {
  const row = await db.get<{ force_closed_at: string | null }>("SELECT force_closed_at FROM incidents WHERE id = ?", [incidentId]);
  return !!row?.force_closed_at;
}

export const postmortemRoutes: Route[] = [
  // --- Post-incident flow: read-only view of the FIXED checklist for an
  // incident (derived from incident status + post-mortem + action items).
  // GET /api/incidents/:id/post-incident-flow ---
  authed("GET", /^\/api\/incidents\/([^/]+)\/post-incident-flow$/, async ({ env, params }) => {
    const incidentId = pathParam(params[1]);
    const db = new D1Db(env.DB);
    const incident = await db.get<{ status: IncidentStatus }>(
      "SELECT status FROM incidents WHERE id = ?",
      [incidentId],
    );
    if (!incident) return json({ error: "not_found" }, 404);
    return json(await buildPostIncidentFlow(db, incidentId, incident.status, { trackerConfigured: buildIssueTracker(env) !== null }));
  }),

  // Any method needs a session here (as before); GET, POST and PUT are served.
  authed("*", /^\/api\/incidents\/([^/]+)\/postmortem$/, async ({ request, env, session, params }) => {
    const incidentId = pathParam(params[1]);
    const store = new PostmortemStore(new D1Db(env.DB));

    if (request.method === "GET") {
      const pm = await store.get(incidentId);
      return pm ? json(pm) : json({ error: "not_found" }, 404);
    }
    // POST => (re)generate the AI draft from the timeline. The text is
    // rewritten; follow-ups people already have are kept (#429).
    // Only once resolved, like publish (#502): a draft generated while open
    // says "no resolution is recorded", and the resolve draft then keeps that
    // text as if a person wrote it. People can still write a draft by hand (PUT).
    if (request.method === "POST") {
      const incident = await new D1Db(env.DB).get<{ status: IncidentStatus }>(
        "SELECT status FROM incidents WHERE id = ?",
        [incidentId],
      );
      if (!incident) return json({ error: "incident_not_found" }, 404);
      if (await isForceClosed(new D1Db(env.DB), incidentId)) return json({ error: "force_closed" }, 409);
      if (incident.status !== "resolved") return json({ error: "not_resolved" }, 409);
      const pm = await generatePostmortemDraft(env, incidentId, { keepItems: true });
      return pm ? json(pm) : json({ error: "incident_not_found" }, 404);
    }
    // PUT => save human edits.
    if (request.method === "PUT") {
      const b = await Body.from(request);
      // Read and check the body first: a wrong-typed field used to save as ""
      // (wiping it), a non-list action_items deleted every item, and a
      // malformed item was skipped (deleting that item). All are refused now.
      // Absent or null means "not sent" (as everywhere in validate.ts): that
      // field keeps its stored value, and a missing action_items keeps every
      // follow-up with its owner, due date, done tick and Jira key. Only an
      // explicit "" clears a field and an explicit [] clears the list (#501).
      const text = (field: string) => b.string(field, `invalid_${field}`, { max: PM_FIELD_MAX, longCode: "too_long" });
      const sent = {
        summary: text("summary"),
        impact: text("impact"),
        root_cause: text("root_cause"),
        contributing_factors: text("contributing_factors"),
        // Strings, or {id, description} so a reworded item keeps its owner/due (#291).
        action_items: b.list("action_items", isPmItem, "invalid_action_items")?.map((x) => pmItem(x)!),
      };
      if (
        sent.action_items &&
        (sent.action_items.length > PM_ITEMS_MAX || sent.action_items.some((x) => x.description.length > PM_ITEM_MAX))
      ) {
        refuse("too_long");
      }
      // Unknown incident: 404, not an FK failure that surfaces as an HTML 500.
      const known = await new D1Db(env.DB).get("SELECT id FROM incidents WHERE id = ?", [incidentId]);
      if (!known) return json({ error: "not_found" }, 404);
      if (await isForceClosed(new D1Db(env.DB), incidentId)) return json({ error: "force_closed" }, 409);
      // A published post-mortem is final; saving silently did nothing before.
      const existing = await store.get(incidentId);
      if (existing?.status === "published") return json({ error: "already_published" }, 409);
      // Optional: the `updated_at` the editor started from (#711). Callers that
      // omit it save as before.
      const baseUpdatedAt = b.string("updated_at", "invalid_updated_at", { max: 64 });
      const draft = {
        summary: sent.summary ?? existing?.summary ?? "",
        impact: sent.impact ?? existing?.impact ?? "",
        root_cause: sent.root_cause ?? existing?.root_cause ?? "",
        contributing_factors: sent.contributing_factors ?? existing?.contributing_factors ?? "",
        // Re-sent by id, so each one pairs with its own row and keeps its state.
        action_items: sent.action_items ?? (existing?.action_items ?? []).map((a) => ({ id: a.id, description: a.description })),
      };
      // The publish can also land after the check above (#569): then nothing
      // was written, so say so rather than return the published text as saved.
      const { saved, stale, pm } = await store.trySaveDraft(incidentId, draft, baseUpdatedAt);
      if (stale) return json({ error: "changed_since", updated_at: pm.updated_at }, 409);
      if (!saved) return json({ error: "already_published" }, 409);
      await recordAudit(env, { actor: `web:${session.user_id}`, action: "postmortem.save", target_type: "incident", target_id: incidentId });
      return json(pm);
    }
    return null;
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/postmortem\/publish$/, async ({ env, ctx, session, params }) => {
    const incidentId = pathParam(params[1]);
    const db = new D1Db(env.DB);
    const row = await db.get<{ status: string; pm_status: string | null }>(
      `SELECT i.status AS status,
              (SELECT p.status FROM postmortems p WHERE p.incident_id = i.id) AS pm_status
         FROM incidents i WHERE i.id = ?`,
      [incidentId],
    );
    if (!row || !row.pm_status) return json({ error: "not_found" }, 404);
    if (await isForceClosed(db, incidentId)) return json({ error: "force_closed" }, 409);
    if (row.status !== "resolved") return json({ error: "not_resolved" }, 409);
    // Publishing again (a second person, a retry, a double click) changes
    // nothing: no new published time, audit entry or action-item export (#308).
    if (row.pm_status === "published") return json({ ok: true, already_published: true });
    const store = new PostmortemStore(db);
    // Publishing is final, so an empty draft is refused, not locked in (#725).
    const draft = await store.get(incidentId);
    if (draft && isEmptyPostmortem(draft)) {
      return json({ error: "empty_postmortem", message: EMPTY_POSTMORTEM_MESSAGE }, 409);
    }
    await store.publish(incidentId);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "postmortem.publish",
      target_type: "incident",
      target_id: incidentId,
    });
    // Tell the channel: the "publish this draft?" prompt in Slack is rewritten
    // (also one already answered "Keep as draft"), or a note is posted (#308).
    try {
      const { announceWebPublish } = await import("../../incidents/suggestions");
      await announceWebPublish(env, incidentId, `web:${session.user_id}`);
    } catch {
      /* non-fatal */
    }
    // Export action items to Jira on publish (best-effort; no-op if unconfigured).
    ctx.waitUntil(
      (async () => {
        try {
          const { exportActionItemsToJira } = await import("../../postmortem/jiraExport");
          await exportActionItemsToJira(env, incidentId);
        } catch {
          /* non-fatal */
        }
      })(),
    );
    return json({ ok: true });
  }),

  authed("POST", /^\/api\/postmortem-action-items\/([^/]+)$/, async ({ request, env, session, params }) => {
    const body = await Body.from(request);
    const b = body.raw;
    // `done` must be a boolean: "true" used to be ignored, and with no other
    // key the legacy bare-POST path then REOPENED the item.
    const doneSent = body.boolean("done", "bad_done");
    const store = new PostmortemStore(new D1Db(env.DB));
    const itemId = pathParam(params[1]);
    // Owner and due date (#275): only the keys sent change; null clears.
    const patch: { owner?: string | null; owner_slack_id?: string | null; due_at?: string | null } = {};
    if ("owner_slack_id" in b) {
      const v = b.owner_slack_id;
      if (v !== null && !(typeof v === "string" && /^[UW][A-Z0-9]{2,20}$/.test(v))) return json({ error: "bad_owner" }, 400);
      patch.owner_slack_id = v as string | null;
    }
    if ("owner" in b) {
      const v = b.owner;
      if (v !== null && !(typeof v === "string" && v.length <= 100)) return json({ error: "bad_owner" }, 400);
      patch.owner = v as string | null;
    }
    if ("due_at" in b) {
      const v = b.due_at;
      if (v !== null && !(typeof v === "string" && /^\d{4}-\d{2}-\d{2}(T|$)/.test(v.trim()) && !Number.isNaN(parseTimeStrict(v)))) return json({ error: "bad_due_at" }, 400);
      patch.due_at = v === null ? null : new Date(v as string).toISOString();
    }
    // An unknown item is a 404 whatever is being changed (#391): done,
    // a bare POST, or owner/due. Checked once, before anything is written.
    if (!(await store.actionItemExists(itemId))) return json({ error: "not_found" }, 404);
    if (doneSent !== undefined) await store.setActionItemDone(itemId, doneSent);
    else if (!Object.keys(patch).length) await store.setActionItemDone(itemId, false); // legacy: bare POST reopened
    if (Object.keys(patch).length) await store.setActionItemOwnerDue(itemId, patch);
    // A bare POST reopens the item (legacy), so it is audited as done: false.
    const done = doneSent !== undefined ? doneSent : Object.keys(patch).length ? undefined : false;
    const changed = { ...patch, ...(done === undefined ? {} : { done }) };
    if (Object.keys(changed).length) {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "postmortem.action_item.update",
        target_type: "action_item",
        target_id: itemId,
        detail: changed,
      });
    }
    return json({ ok: true });
  }),
];
