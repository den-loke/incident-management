/// <reference types="@cloudflare/workers-types" />
// Scheduled maintenance windows.

import { authed, type Route } from "../router";
import { json, readJson, given, MAINT_MAX_MS, MAINT_BODY_MAX } from "../respond";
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
    const body = await readJson(request);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    const startsAt = typeof body?.starts_at === "string" ? body.starts_at : "";
    const endsAt = typeof body?.ends_at === "string" ? body.ends_at : "";
    if (!title || !startsAt || !endsAt) {
      return json({ error: "title_starts_ends_required" }, 400);
    }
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
    if (typeof body?.body === "string" && body.body.length > MAINT_BODY_MAX) return json({ error: "body_too_long" }, 400);
    if (given(body?.regions) && !(Array.isArray(body?.regions) && (body.regions as unknown[]).every((r) => isRegionId(r)))) {
      return json({ error: "invalid_regions" }, 400);
    }
    const requested = Array.isArray(body?.components)
      ? (body.components as unknown[]).filter((c): c is string => typeof c === "string")
      : [];
    const components = [...new Set(requested)];
    if (components.length > 20) return json({ error: "too_many_components" }, 400);
    if (components.length > 0) {
      // Only real components: an unknown id used to be accepted and then did nothing.
      const known = new Set((await new InternalStatusSink(new D1Db(env.DB)).listComponents()).map((c) => c.id));
      if (components.some((c) => !known.has(c))) return json({ error: "unknown_component" }, 400);
    }
    const w = await scheduleMaintenance(env, {
      title,
      body: typeof body?.body === "string" ? body.body : undefined,
      components,
      regions: parseRegions(body?.regions),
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
