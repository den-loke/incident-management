/// <reference types="@cloudflare/workers-types" />
// Post-mortems, their action items and the post-incident checklist.

import { authed, type Route } from "../router";
import { json, readJson, str, pmItem, PM_FIELD_MAX, PM_ITEMS_MAX, PM_ITEM_MAX } from "../respond";
import { recordAudit } from "../../audit/log";
import { type IncidentStatus } from "../../status/types";
import { D1Db } from "../../status/d1";
import { PostmortemStore } from "../../postmortem/store";
import { generatePostmortemDraft } from "../../postmortem/service";
import { buildPostIncidentFlow } from "../../postmortem/postIncidentFlow";

export const postmortemRoutes: Route[] = [
  // --- Post-incident flow: read-only view of the FIXED checklist for an
  // incident (derived from incident status + post-mortem + action items).
  // GET /api/incidents/:id/post-incident-flow (session-gated). ---
  authed("GET", /^\/api\/incidents\/([^/]+)\/post-incident-flow$/, async ({ env, params }) => {
    const incidentId = decodeURIComponent(params[1]);
    const db = new D1Db(env.DB);
    const incident = await db.get<{ status: IncidentStatus }>(
      "SELECT status FROM incidents WHERE id = ?",
      [incidentId],
    );
    if (!incident) return json({ error: "not_found" }, 404);
    return json(await buildPostIncidentFlow(db, incidentId, incident.status));
  }),

  authed("*", /^\/api\/incidents\/([^/]+)\/postmortem$/, async ({ request, env, params }) => {
    const incidentId = decodeURIComponent(params[1]);
    const store = new PostmortemStore(new D1Db(env.DB));

    if (request.method === "GET") {
      const pm = await store.get(incidentId);
      return pm ? json(pm) : json({ error: "not_found" }, 404);
    }
    // POST => (re)generate the AI draft from the timeline.
    if (request.method === "POST") {
      const pm = await generatePostmortemDraft(env, incidentId);
      return pm ? json(pm) : json({ error: "incident_not_found" }, 404);
    }
    // PUT => save human edits.
    if (request.method === "PUT") {
      const b = await readJson(request);
      // Unknown incident: 404, not an FK failure that surfaces as an HTML 500.
      const known = await new D1Db(env.DB).get("SELECT id FROM incidents WHERE id = ?", [incidentId]);
      if (!known) return json({ error: "not_found" }, 404);
      // A published post-mortem is final; saving silently did nothing before.
      if ((await store.get(incidentId))?.status === "published") return json({ error: "already_published" }, 409);
      const fields = [b?.summary, b?.impact, b?.root_cause, b?.contributing_factors];
      const items = Array.isArray(b?.action_items) ? (b.action_items as unknown[]) : [];
      if (
        fields.some((f) => typeof f === "string" && f.length > PM_FIELD_MAX) ||
        items.length > PM_ITEMS_MAX ||
        items.some((x) => (pmItem(x)?.description.length ?? 0) > PM_ITEM_MAX)
      ) {
        return json({ error: "too_long" }, 400);
      }
      const pm = await store.saveDraft(incidentId, {
        summary: str(b?.summary),
        impact: str(b?.impact),
        root_cause: str(b?.root_cause),
        contributing_factors: str(b?.contributing_factors),
        // Strings, or {id, description} so a reworded item keeps its owner/due (#291).
        action_items: items.map(pmItem).filter((x) => x !== null),
      });
      return json(pm);
    }
    return null;
  }),

  authed("POST", /^\/api\/incidents\/([^/]+)\/postmortem\/publish$/, async ({ env, ctx, params, session }) => {
    const incidentId = decodeURIComponent(params[1]);
    const db = new D1Db(env.DB);
    const row = await db.get<{ status: string; pm_status: string | null }>(
      `SELECT i.status AS status,
              (SELECT p.status FROM postmortems p WHERE p.incident_id = i.id) AS pm_status
         FROM incidents i WHERE i.id = ?`,
      [incidentId],
    );
    if (!row || !row.pm_status) return json({ error: "not_found" }, 404);
    if (row.status !== "resolved") return json({ error: "not_resolved" }, 409);
    // Publishing again (a second person, a retry, a double click) changes
    // nothing: no new published time, audit entry or action-item export (#308).
    if (row.pm_status === "published") return json({ ok: true, already_published: true });
    const store = new PostmortemStore(db);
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

  authed("POST", /^\/api\/postmortem-action-items\/([^/]+)$/, async ({ request, env, params }) => {
    const b = await readJson(request);
    const store = new PostmortemStore(new D1Db(env.DB));
    const itemId = decodeURIComponent(params[1]);
    // Owner and due date (#275): only the keys sent change; null clears.
    const patch: { owner?: string | null; owner_slack_id?: string | null; due_at?: string | null } = {};
    if (b && "owner_slack_id" in b) {
      const v = b.owner_slack_id;
      if (v !== null && !(typeof v === "string" && /^[UW][A-Z0-9]{2,20}$/.test(v))) return json({ error: "bad_owner" }, 400);
      patch.owner_slack_id = v as string | null;
    }
    if (b && "owner" in b) {
      const v = b.owner;
      if (v !== null && !(typeof v === "string" && v.length <= 100)) return json({ error: "bad_owner" }, 400);
      patch.owner = v as string | null;
    }
    if (b && "due_at" in b) {
      const v = b.due_at;
      if (v !== null && !(typeof v === "string" && !Number.isNaN(Date.parse(v)))) return json({ error: "bad_due_at" }, 400);
      patch.due_at = v === null ? null : new Date(v as string).toISOString();
    }
    if (b && typeof b.done === "boolean") await store.setActionItemDone(itemId, b.done);
    else if (!Object.keys(patch).length) await store.setActionItemDone(itemId, false); // legacy: bare POST reopened
    if (Object.keys(patch).length && !(await store.setActionItemOwnerDue(itemId, patch))) {
      return json({ error: "not_found" }, 404);
    }
    return json({ ok: true });
  }),
];
