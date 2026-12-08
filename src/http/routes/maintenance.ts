/// <reference types="@cloudflare/workers-types" />
// Scheduled maintenance windows.

import { authed, type Route } from "../router";
import { Body, isString, refuse } from "../validate";
import { json, MAINT_MAX_MS, MAINT_BODY_MAX } from "../respond";
import { isRegionId, parseRegions } from "../../regions";
import { recordAudit } from "../../audit/log";
import { D1Db } from "../../status/d1";
import { InternalStatusSink } from "../../status/internalSink";
import { scheduleMaintenance, listMaintenance, cancelMaintenance } from "../../maintenance/service";

export const maintenanceRoutes: Route[] = [
  // --- Scheduled maintenance (session-gated). See ROADMAP "Scheduled maintenance". ---
  authed("GET", "/api/maintenance", async ({ env }) => {
    return json({ windows: await listMaintenance(env) });
  }),

  authed("POST", "/api/maintenance", async ({ request, env, session }) => {
    const b = await Body.from(request);
    const MISSING = "title_starts_ends_required";
    const title = b.string("title", MISSING, { trim: true }) ?? "";
    const startsAt = b.string("starts_at", MISSING) ?? "";
    const endsAt = b.string("ends_at", MISSING) ?? "";
    if (!title || !startsAt || !endsAt) refuse(MISSING);
    if (title.length > 200) return json({ error: "title_too_long" }, 400);
    if (Number.isNaN(Date.parse(startsAt)) || Number.isNaN(Date.parse(endsAt))) {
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
    // A wrong-typed body or component list is refused; both used to be dropped.
    const note = b.string("body", "invalid_body", { max: MAINT_BODY_MAX, longCode: "body_too_long" });
    const regions = parseRegions(b.list("regions", isRegionId, "invalid_regions"));
    const components = [...new Set(b.list("components", isString, "invalid_components") ?? [])];
    if (components.length > 20) return json({ error: "too_many_components" }, 400);
    if (components.length > 0) {
      // Only real components: an unknown id used to be accepted and then did nothing.
      const known = new Set((await new InternalStatusSink(new D1Db(env.DB)).listComponents()).map((c) => c.id));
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

  authed("POST", /^\/api\/maintenance\/([^/]+)\/cancel$/, async ({ env, params }) => {
    const ok = await cancelMaintenance(env, decodeURIComponent(params[1]));
    return ok ? json({ ok: true }) : json({ error: "not_found" }, 404);
  }),
];
