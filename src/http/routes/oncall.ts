/// <reference types="@cloudflare/workers-types" />
// On-call web section (read + actions). Actions reuse the SAME functions the
// Slack buttons drive. See docs/SPEC_ONCALL.md §6.
import { parseTimeStrict } from "../../incidents/facts";
import { DrillsOnlyError } from "../../incidents/drillsOnly";
import { recordAudit } from "../../audit/log";
import { D1Db } from "../../status/d1";
import { getAlert } from "../../oncall/alerts";
import { ackAlert, isRecoveredUnpromoted, promoteAlertToIncident } from "../../oncall/escalation";
import { cancelOverride, setOverride } from "../../oncall/rotation";
import { addResponder, updateResponder, removeResponder, reorderResponders, syncRosterFromEngineering } from "../../oncall/roster";
import { buildOncallSection } from "../../oncall/webApi";
import { resolveNames } from "../../slack/directory";
import { Body, isString, refuse, pathParam } from "../validate";
import { collectUserIds, json, PHONE_MAX, WEB_NAME_MAX } from "../respond";
import { authed, type Route } from "../router";

// Same bound as a maintenance window: a typo in the year must not pin one
// responder on call for years (#477).
const OVERRIDE_MAX_MS = 90 * 24 * 60 * 60 * 1000;

export const oncallRoutes: Route[] = [
  authed("GET", "/api/oncall", async ({ env }) => {
    const section = await buildOncallSection(env);
    const user_names = await resolveNames(env, collectUserIds(section));
    return json({ ...section, user_names });
  }),

  authed("POST", /^\/api\/oncall\/alerts\/([^/]+)\/ack$/, async ({ env, session, params }) => {
    const alertId = pathParam(params[1]);
    // Unknown alert: 404, like /promote, rather than a 200 "ignored" (#469).
    if (!(await getAlert(env, alertId))) return json({ error: "not_found" }, 404);
    const out = await ackAlert(env, alertId, `web:${session.user_id}`);
    // A recovered alert is refused like /promote refuses it (#533).
    if (out.result === "ignored" && out.reason === "alert_recovered") {
      return json({ error: "alert_recovered", message: "This alert already recovered, so there is nothing to acknowledge." }, 409);
    }
    if (out.result === "acked") {
      await recordAudit(env, { actor: `web:${session.user_id}`, action: "alert.ack", target_type: "alert", target_id: alertId });
    }
    return json(out);
  }),

  authed("POST", /^\/api\/oncall\/alerts\/([^/]+)\/promote$/, async ({ env, session, params }) => {
    const alertId = pathParam(params[1]);
    if (isRecoveredUnpromoted(await getAlert(env, alertId))) {
      return json({ error: "alert_recovered", message: "This alert already recovered. Declare an incident if it's still a problem." }, 409);
    }
    let res: Awaited<ReturnType<typeof promoteAlertToIncident>>;
    try {
      res = await promoteAlertToIncident(env, alertId, `web:${session.user_id}`);
    } catch (e) {
      // Drills-only mode (#547): an alert from before the flag can't become a real incident.
      if (e instanceof DrillsOnlyError) return json({ error: "drills_only", message: e.message }, 403);
      throw e;
    }
    if (res) {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "alert.promote",
        target_type: "alert",
        target_id: alertId,
        detail: { incident_id: res.incidentId },
      });
      return json(res);
    }
    // Null is either an unknown alert or a promotion still in flight elsewhere.
    const known = await new D1Db(env.DB).get<{ id: string }>("SELECT id FROM oncall_alerts WHERE id = ?", [alertId]);
    return known ? json({ error: "promotion_in_progress" }, 409) : json({ error: "not_found" }, 404);
  }),

  // Attach an open alert to an incident that is already open (#227).
  authed("POST", /^\/api\/oncall\/alerts\/([^/]+)\/attach$/, async ({ request, env, session, params }) => {
    const alertId = pathParam(params[1]);
    const incidentId = (await Body.from(request)).string("incident_id", "incident_id_required", { trim: true, max: 64, longCode: "incident_id_required" });
    if (!incidentId) refuse("incident_id_required");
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

  // --- On-call roster (engineering) management. Rotation order
  // = responders' sort_order; changes regenerate future base shifts. ---
  authed("POST", "/api/oncall/responders/sync", async ({ env, session }) => {
    const res = await syncRosterFromEngineering(env);
    if (res.reason) return json(res, 400);
    if (res.added.length) {
      await recordAudit(env, { actor: `web:${session.user_id}`, action: "oncall.responders.sync", detail: { added: res.added } });
    }
    return json(res);
  }),

  authed("POST", "/api/oncall/responders", async ({ request, env, session }) => {
    const b = await Body.from(request);
    const id = b.string("id", "id_required", { trim: true });
    if (!id) refuse("id_required");
    // A wrong-typed name or phone is refused; it used to be dropped (a phone of
    // the wrong type silently became "no phone").
    const name = b.string("name", "invalid_name", { max: WEB_NAME_MAX });
    const phone = b.nullableString("phone", "invalid_phone", { max: PHONE_MAX }) ?? null;
    try {
      const r = await addResponder(env, { id, name, phone });
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "oncall.responder.add",
        target_type: "user",
        target_id: r.id,
        detail: { name: r.name },
      });
      return json(r, 201);
    } catch (e) {
      return json({ error: String((e as Error).message) }, 400);
    }
  }),

  authed("POST", "/api/oncall/responders/reorder", async ({ request, env, session }) => {
    // The whole rotation order: a non-string id used to be dropped, shifting
    // everyone after it.
    const ids = (await Body.from(request)).list("ids", isString, "invalid_ids") ?? refuse("invalid_ids");
    const responders = await reorderResponders(env, ids);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "oncall.responders.reorder",
      detail: { order: responders.map((x) => x.id) },
    });
    return json({ responders });
  }),

  // Any method needs a session here (as before); only PATCH and DELETE are served.
  authed("*", /^\/api\/oncall\/responders\/([^/]+)$/, async ({ request, env, session, params }) => {
    const id = pathParam(params[1]);
    if (request.method === "PATCH") {
      // Only the keys sent change; null clears the phone. A wrong type is refused, not ignored.
      const b = await Body.from(request);
      const edit = {
        name: b.string("name", "invalid_name", { max: WEB_NAME_MAX }),
        phone: b.nullableString("phone", "invalid_phone", { max: PHONE_MAX }),
        active: b.boolean("active", "invalid_active"),
      };
      let r;
      try {
        r = await updateResponder(env, id, edit);
      } catch (e) {
        // Pausing the only active responder is refused like removing them (#525).
        if (e instanceof Error && e.message === "min_one") return json({ error: "min_one" }, 409);
        throw e;
      }
      if (!r) return json({ error: "not_found" }, 404);
      // Audit only what was applied, not every key that was sent.
      const changed: Record<string, unknown> = Object.fromEntries(Object.entries(edit).filter(([, v]) => v !== undefined));
      // A phone number is personal: record that it changed, not the number.
      if ("phone" in changed) changed.phone = changed.phone === null ? "cleared" : "changed";
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "oncall.responder.update",
        target_type: "user",
        target_id: id,
        detail: changed,
      });
      return json(r);
    }
    if (request.method === "DELETE") {
      const res = await removeResponder(env, id);
      if (res.removed) {
        await recordAudit(env, { actor: `web:${session.user_id}`, action: "oncall.responder.remove", target_type: "user", target_id: id });
        return json({ ok: true });
      }
      return json({ error: res.reason ?? "failed" }, res.reason === "not_found" ? 404 : 409);
    }
    return null;
  }),

  authed("POST", "/api/oncall/overrides", async ({ request, env, session }) => {
    const b = await Body.from(request);
    const MISSING = "responder_starts_ends_required";
    const responder = b.string("responder", MISSING, { trim: true }) ?? "";
    const startsAt = b.string("starts_at", MISSING) ?? "";
    const endsAt = b.string("ends_at", MISSING) ?? "";
    if (!responder || !startsAt || !endsAt) refuse(MISSING);
    if (Number.isNaN(parseTimeStrict(startsAt)) || Number.isNaN(parseTimeStrict(endsAt))) {
      return json({ error: "invalid_dates" }, 400);
    }
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      return json({ error: "end_before_start" }, 400);
    }
    if (Date.parse(endsAt) <= Date.now()) return json({ error: "already_ended" }, 400);
    if (Date.parse(endsAt) - Date.parse(startsAt) > OVERRIDE_MAX_MS) return json({ error: "window_too_long" }, 400);
    const known = await new D1Db(env.DB).get<{ id: string; active: number }>(
      "SELECT id, active FROM oncall_responders WHERE id = ?",
      [responder],
    );
    if (!known) return json({ error: "unknown_responder" }, 400);
    if (known.active !== 1) return json({ error: "inactive_responder" }, 400);
    const id = await setOverride(env, responder, startsAt, endsAt);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "oncall.override.set",
      target_type: "user",
      target_id: responder,
      detail: { shift_id: id, starts_at: new Date(startsAt).toISOString(), ends_at: new Date(endsAt).toISOString() },
    });
    return json({ id }, 201);
  }),

  // End an override early (#477). The row is kept (ends now, or at its start if
  // it hasn't begun) so the audit trail and history still show it.
  authed("POST", /^\/api\/oncall\/overrides\/([^/]+)\/cancel$/, async ({ env, session, params }) => {
    const id = pathParam(params[1]);
    const out = await cancelOverride(env, id);
    if (out.result === "not_found") return json({ error: "not_found" }, 404);
    if (out.result === "already_ended") return json({ error: "already_ended" }, 409);
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "oncall.override.cancel",
      target_type: "user",
      target_id: out.responder,
      detail: { shift_id: id, starts_at: out.starts_at, ends_at: out.ends_at, previous_ends_at: out.previous_ends_at },
    });
    return json({ ok: true, ends_at: out.ends_at });
  }),
];
