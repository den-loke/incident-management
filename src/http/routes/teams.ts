/// <reference types="@cloudflare/workers-types" />
// People pickers, response teams and drill teams.

import { authed, type Route } from "../router";
import { json, readJson, given } from "../respond";
import { recordAudit } from "../../audit/log";
import { D1Db } from "../../status/d1";
import { resolveTeams, setTeamMember, isTeamKey } from "../../teams/service";
import { StakeholderStore } from "../../stakeholders/store";
import { resolveNames } from "../../slack/directory";

export const teamRoutes: Route[] = [
  // --- Workspace people (humans only) for the web pickers. GET /api/people ---
  authed("GET", "/api/people", async ({ env }) => {
    const { listPeople } = await import("../../slack/people");
    return json({ people: await listPeople(env) });
  }),

  // --- Response teams (linked Slack user groups), session-gated. Read-only —
  // membership is managed in Slack. GET /api/teams ---
  authed("GET", "/api/teams", async ({ env }) => {
    const teams = await resolveTeams(env);
    // Home-tab opt-in stakeholders are a separate source from the linked
    // Stakeholders usergroup; surface both so the web Teams page lists who
    // actually gets invited to new incident channels.
    const stakeholder_optins = await new StakeholderStore(new D1Db(env.DB)).list();
    // Drill teams (#317): who takes part in drills, and whose turn the next drill page is.
    const { resolveDrillTeams, drillOnCall, drillTurn } = await import("../../teams/drill");
    const drill_teams = await resolveDrillTeams(env);
    const drill_next_page = (await drillOnCall(env, await drillTurn(env)))?.id ?? null;
    const teamIds = [...teams, ...drill_teams].flatMap((t) => t.members);
    const user_names = await resolveNames(env, [...teamIds, ...stakeholder_optins]);
    return json({ teams, stakeholder_optins, drill_teams, drill_next_page, user_names });
  }),

  // --- Drill team membership (#317). Session-gated; anyone signed in may edit,
  // as with the app-managed response teams.
  // POST /api/drill-teams/:key/members {user_id, phone?} · DELETE /api/drill-teams/:key/members/:user_id
  authed(["POST", "DELETE"], /^\/api\/drill-teams\/([^/]+)\/members(?:\/([^/]+))?$/, async ({ request, env, params, session }) => {
    const { isDrillTeamKey, isPhone, addDrillTeamMember, removeDrillTeamMember } = await import("../../teams/drill");
    const key = decodeURIComponent(params[1]);
    if (!isDrillTeamKey(key)) return json({ error: "unknown_team" }, 404);
    const body = request.method === "POST" ? await readJson(request) : null;
    const userId =
      request.method === "POST"
        ? typeof body?.user_id === "string" ? body.user_id.trim() : ""
        : params[2] ? decodeURIComponent(params[2]) : "";
    if (!/^[UW][A-Z0-9]{6,}$/.test(userId)) return json({ error: "user_id_invalid" }, 400);
    let changed: boolean;
    if (request.method === "POST") {
      let phone: string | null | undefined;
      if (body?.phone === null || body?.phone === "") phone = null;
      else if (typeof body?.phone === "string") {
        phone = body.phone.replace(/[\s()-]/g, "");
        if (!isPhone(phone)) return json({ error: "phone_invalid", message: "Use the international format, for example +61412345678." }, 400);
      } else if (given(body?.phone)) return json({ error: "phone_invalid" }, 400);
      changed = (await addDrillTeamMember(env, key, userId, phone)) !== "noop";
    } else {
      changed = await removeDrillTeamMember(env, key, userId);
    }
    if (changed) {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: request.method === "POST" ? "drill_team.member_set" : "drill_team.member_remove",
        target_type: "team",
        target_id: `drill:${key}`,
        detail: { user_id: userId },
      });
    }
    return json({ ok: true, changed });
  }),

  // --- App-managed team membership (fallback when a team has no usable Slack
  // group, e.g. user groups deactivated on Slack's free plan). Session-gated.
  // POST /api/teams/:key/members {user_id} · DELETE /api/teams/:key/members/:user_id
  // Refused with 409 while the team is managed by a readable Slack group. ---
  authed(["POST", "DELETE"], /^\/api\/teams\/([^/]+)\/members(?:\/([^/]+))?$/, async ({ request, env, params, session }) => {
    const key = decodeURIComponent(params[1]);
    if (!isTeamKey(key)) return json({ error: "unknown_team" }, 404);
    let userId = "";
    if (request.method === "POST") {
      const body = await readJson(request);
      userId = typeof body?.user_id === "string" ? body.user_id.trim() : "";
    } else {
      userId = params[2] ? decodeURIComponent(params[2]) : "";
    }
    if (!/^[UW][A-Z0-9]{6,}$/.test(userId)) return json({ error: "user_id_invalid" }, 400);
    const member = request.method === "POST";
    const outcome = await setTeamMember(env, key, userId, member);
    if (outcome === "slack_managed") return json({ error: "slack_managed" }, 409);
    if (outcome === "changed") {
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: member ? "team.member_add" : "team.member_remove",
        target_type: "team",
        target_id: key,
        detail: { user_id: userId },
      });
    }
    return json({ ok: true, outcome });
  }),
];
