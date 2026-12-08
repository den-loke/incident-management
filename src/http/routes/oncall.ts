/// <reference types="@cloudflare/workers-types" />
// Web On-call section: alerts, roster, overrides. Actions reuse the functions
// the Slack buttons drive (docs/SPEC_ONCALL.md §6).

import { authed, type Route } from "../router";
import { json, collectUserIds, readJson } from "../respond";
import { recordAudit } from "../../audit/log";
import { D1Db } from "../../status/d1";
import { getAlert } from "../../oncall/alerts";
import { resolveNames } from "../../slack/directory";
import { ackAlert, isRecoveredUnpromoted, promoteAlertToIncident } from "../../oncall/escalation";
import { setOverride } from "../../oncall/rotation";
import { addResponder, updateResponder, removeResponder, reorderResponders, syncRosterFromEngineering } from "../../oncall/roster";
import { buildOncallSection } from "../../oncall/webApi";

export const oncallRoutes: Route[] = [
  // --- On-call web section (read + actions), gated behind a Slack session.
  // Actions reuse the SAME functions the Slack buttons drive. See §6.
  authed("GET", "/api/oncall", async ({ env }) => {
    const section = await buildOncallSection(env);
    const user_names = await resolveNames(env, collectUserIds(section));
    return json({ ...section, user_names });
  }),

  authed("POST", /^\/api\/oncall\/alerts\/([^/]+)\/ack$/, async ({ env, params, session }) => {
    const out = await ackAlert(env, decodeURIComponent(params[1]), `web:${session.user_id}`);
    return json(out);
  }),

  authed("POST", /^\/api\/oncall\/alerts\/([^/]+)\/promote$/, async ({ env, params, session }) => {
    const alertId = decodeURIComponent(params[1]);
    if (isRecoveredUnpromoted(await getAlert(env, alertId))) {
      return json({ error: "alert_recovered", message: "This alert already recovered. Declare an incident if it's still a problem." }, 409);
    }
    const res = await promoteAlertToIncident(env, alertId, `web:${session.user_id}`);
    if (res) return json(res);
    // Null is either an unknown alert or a promotion still in flight elsewhere.
    const known = await new D1Db(env.DB).get<{ id: string }>("SELECT id FROM oncall_alerts WHERE id = ?", [alertId]);
    return known ? json({ error: "promotion_in_progress" }, 409) : json({ error: "not_found" }, 404);
  }),

  // Attach an open alert to an incident that is already open (#227).
  authed("POST", /^\/api\/oncall\/alerts\/([^/]+)\/attach$/, async ({ request, env, params, session }) => {
    const alertId = decodeURIComponent(params[1]);
    const body = (await request.json().catch(() => null)) as { incident_id?: unknown } | null;
    const incidentId = typeof body?.incident_id === "string" ? body.incident_id.trim() : "";
    if (!incidentId || incidentId.length > 64) return json({ error: "incident_id_required" }, 400);
    const { attachAlertToIncident, attachRefusalText } = await import("../../oncall/attach");
    const out = await attachAlertToIncident(env, alertId, incidentId, `web:${session.user_id}`);
    if (out.result === "attached") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "alert.attach",
        target_type: "alert",
        target_id: alertId,
        detail: { incident_id: incidentId },
      });
      return json({ incidentId: out.incidentId });
    }
    const notFound = out.reason === "alert_not_found" || out.reason === "incident_not_found";
    return json(
      { error: out.reason, message: attachRefusalText(out.reason, out.incidentId), incident_id: out.incidentId ?? null },
      notFound ? 404 : 409,
    );
  }),

  // --- On-call roster (engineering) management, session-gated. Rotation order
  // = responders' sort_order; changes regenerate future base shifts. ---
  authed("POST", "/api/oncall/responders/sync", async ({ env }) => {
    const res = await syncRosterFromEngineering(env);
    return res.reason ? json(res, 400) : json(res);
  }),

  authed("POST", "/api/oncall/responders", async ({ request, env }) => {
    const body = await readJson(request);
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!id) return json({ error: "id_required" }, 400);
    try {
      const r = await addResponder(env, {
        id,
        name: typeof body?.name === "string" ? body.name : undefined,
        phone: typeof body?.phone === "string" ? body.phone : null,
      });
      return json(r, 201);
    } catch (e) {
      return json({ error: String((e as Error).message) }, 400);
    }
  }),

  authed("POST", "/api/oncall/responders/reorder", async ({ request, env }) => {
    const body = await readJson(request);
    const ids = Array.isArray(body?.ids) ? (body.ids as unknown[]).filter((x): x is string => typeof x === "string") : [];
    return json({ responders: await reorderResponders(env, ids) });
  }),

  authed("*", /^\/api\/oncall\/responders\/([^/]+)$/, async ({ request, env, params }) => {
    const id = decodeURIComponent(params[1]);
    if (request.method === "PATCH") {
      const body = await readJson(request);
      const r = await updateResponder(env, id, {
        name: typeof body?.name === "string" ? body.name : undefined,
        phone: body?.phone === null ? null : typeof body?.phone === "string" ? body.phone : undefined,
        active: typeof body?.active === "boolean" ? body.active : undefined,
      });
      return r ? json(r) : json({ error: "not_found" }, 404);
    }
    if (request.method === "DELETE") {
      const res = await removeResponder(env, id);
      if (res.removed) return json({ ok: true });
      return json({ error: res.reason ?? "failed" }, res.reason === "not_found" ? 404 : 409);
    }
    return null;
  }),

  authed("POST", "/api/oncall/overrides", async ({ request, env }) => {
    const body = await readJson(request);
    const responder = typeof body?.responder === "string" ? body.responder.trim() : "";
    const startsAt = typeof body?.starts_at === "string" ? body.starts_at : "";
    const endsAt = typeof body?.ends_at === "string" ? body.ends_at : "";
    if (!responder || !startsAt || !endsAt) {
      return json({ error: "responder_starts_ends_required" }, 400);
    }
    if (Number.isNaN(Date.parse(startsAt)) || Number.isNaN(Date.parse(endsAt))) {
      return json({ error: "invalid_dates" }, 400);
    }
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      return json({ error: "end_before_start" }, 400);
    }
    const known = await new D1Db(env.DB).get<{ id: string; active: number }>(
      "SELECT id, active FROM oncall_responders WHERE id = ?",
      [responder],
    );
    if (!known) return json({ error: "unknown_responder" }, 400);
    if (known.active !== 1) return json({ error: "inactive_responder" }, 400);
    const id = await setOverride(env, responder, startsAt, endsAt);
    return json({ id }, 201);
  }),
];
