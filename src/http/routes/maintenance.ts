/// <reference types="@cloudflare/workers-types" />
// Scheduled maintenance. See ROADMAP "Scheduled maintenance".
import { recordAudit } from "../../audit/log";
import { D1Db } from "../../status/d1";
import { InternalStatusSink } from "../../status/internalSink";
import { isRegionId, parseRegions } from "../../incidents/regions";
import { scheduleMaintenance, listMaintenance, cancelMaintenance } from "../../maintenance/service";
import { Body, isString, refuse, pathParam } from "../validate";
import { json } from "../respond";
import { authed, type Route } from "../router";
import { visibleText } from "../../incidents/visibleText";
import { parseTimeStrict } from "../../incidents/facts";

const MAINT_MAX_MS = 90 * 24 * 60 * 60 * 1000; // longest maintenance window
const MAINT_BODY_MAX = 5_000;

export const maintenanceRoutes: Route[] = [
  authed("GET", "/api/maintenance", async ({ env }) => json({ windows: await listMaintenance(env) })),

  authed("POST", "/api/maintenance", async ({ request, env, session }) => {
    const b = await Body.from(request);
    const MISSING = "title_starts_ends_required";
    // A title of only zero-width characters is no title (#513).
    const title = visibleText(b.string("title", MISSING) ?? "");
    const startsAt = b.string("starts_at", MISSING) ?? "";
    const endsAt = b.string("ends_at", MISSING) ?? "";
    if (!title || !startsAt || !endsAt) refuse(MISSING);
    if (title.length > 200) return json({ error: "title_too_long" }, 400);
    if (Number.isNaN(parseTimeStrict(startsAt)) || Number.isNaN(parseTimeStrict(endsAt))) {
      return json({ error: "invalid_dates" }, 400);
    }
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      return json({ error: "end_before_start" }, 400);
    }
    if (Date.parse(endsAt) <= Date.now()) {
      return json({ error: "already_ended" }, 400);
    }
    // Bounds: a window nobody can read or that outlives the plan is a mistake.
    if (Date.parse(endsAt) - Date.parse(startsAt) > MAINT_MAX_MS) return json({ error: "window_too_long" }, 400);
    // A wrong-typed body is refused; it used to be dropped. A string or a
    // non-string component used to save a window on no component (#410).
    const note = b.string("body", "invalid_body", { max: MAINT_BODY_MAX, longCode: "body_too_long" });
    const regions = parseRegions(b.list("regions", isRegionId, "invalid_regions"));
    const components = [...new Set(b.list("components", isString, "invalid_components") ?? [])];
    if (components.length > 20) return json({ error: "too_many_components" }, 400);
    if (components.length > 0) {
      // Only real, active components: an unknown id used to be accepted and then
      // did nothing, and an archived one can't be picked (#465).
      const known = new Set(
        (await new InternalStatusSink(new D1Db(env.DB)).listComponents()).filter((c) => !c.archived_at).map((c) => c.id),
      );
      if (components.some((c) => !known.has(c))) return json({ error: "unknown_component" }, 400);
    }
    const w = await scheduleMaintenance(env, {
      title,
      body: note,
      components,
      regions,
      starts_at: startsAt,
      ends_at: endsAt,
    });
    await recordAudit(env, {
      actor: `web:${session.user_id}`,
      action: "maintenance.schedule",
      target_type: "maintenance",
      target_id: w.id,
      detail: { title, components: w.components, regions: w.regions, starts_at: w.starts_at, ends_at: w.ends_at },
    });
    return json(w, 201);
  }),

  authed("POST", /^\/api\/maintenance\/([^/]+)\/cancel$/, async ({ env, session, params }) => {
    const windowId = pathParam(params[1]);
    const ok = await cancelMaintenance(env, windowId);
    if (!ok) return json({ error: "not_found" }, 404);
    await recordAudit(env, { actor: `web:${session.user_id}`, action: "maintenance.cancel", target_type: "maintenance", target_id: windowId });
    return json({ ok: true });
  }),
];
