// A late-joiner catch-up (#266): when someone joins an incident channel, tell
// them (privately) where things stand. Built from D1, so no model call.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { ROLE_LABEL, type IncidentRole } from "../roles/types";
import { SEVERITY_LABEL, ROUTING_PATH_LABEL } from "../status/types";
import { RoleStore } from "../roles/store";
import { neutralizeBroadcasts } from "../slack/escape";
import { buildRouterSlack } from "../router";
import { auditSlack } from "../audit/log";

/** Joins within this long of the incident being declared are the initial invites: stay quiet. */
export const CATCH_UP_QUIET_MS = 90_000;

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min ago`;
}

interface Row {
  id: string;
  name: string;
  status: string;
  severity: string;
  routing_path: string;
  created_at: string;
  resolved_at: string | null;
  latest_update: string | null;
  latest_update_by: string | null;
  latest_update_at: string | null;
  current_summary: string | null;
}

/** The catch-up text for a user joining the incident's channel, or null to say nothing. */
export async function catchUpText(env: Env, incidentId: string, userId: string, now = Date.now()): Promise<string | null> {
  const db = new D1Db(env.DB);
  const inc = await db.get<Row>(
    "SELECT id, name, status, severity, routing_path, created_at, resolved_at, latest_update, latest_update_by, latest_update_at, current_summary FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return null;
  const age = now - Date.parse(inc.created_at);
  if (age < CATCH_UP_QUIET_MS) return null;
  const title = `*${inc.id}: ${neutralizeBroadcasts(inc.name)}*`;
  if (inc.status === "resolved") {
    return `Welcome, <@${userId}>. ${title} has been resolved. Ask me \`what happened?\` for a recap.`;
  }
  const roles = await new RoleStore(db).list(incidentId);
  const holder = new Map(roles.map((r) => [r.role, r.slack_user_id]));
  const roleLine = (["engineering_lead", "customer_support_lead"] as IncidentRole[])
    .map((r) => `${ROLE_LABEL[r]}: ${holder.get(r) ? `<@${holder.get(r)}>` : "unclaimed"}`)
    .join(" · ");
  const lines = [
    `Welcome, <@${userId}>. Catching you up on ${title}`,
    `• *${inc.status}*, ${SEVERITY_LABEL[inc.severity as keyof typeof SEVERITY_LABEL] ?? inc.severity}, ${
      ROUTING_PATH_LABEL[inc.routing_path as keyof typeof ROUTING_PATH_LABEL] ?? inc.routing_path
    }, open for ${ago(now - Date.parse(inc.created_at)).replace(" ago", "")}`,
    `• ${roleLine}`,
  ];
  if (inc.latest_update) {
    const by = inc.latest_update_by ? `${inc.latest_update_by}, ` : "";
    const when = inc.latest_update_at ? ago(now - Date.parse(inc.latest_update_at)) : "";
    lines.push(`• Latest update (${by}${when}): ${neutralizeBroadcasts(inc.latest_update)}`);
  }
  if (inc.current_summary) lines.push(`• Summary: ${neutralizeBroadcasts(inc.current_summary)}`);
  lines.push("Ask `@bot what's happening?` for more.");
  return lines.join("\n");
}

/** Post the catch-up to the joiner (ephemeral). Best-effort. */
export async function sendCatchUp(env: Env, incidentId: string, channelId: string, userId: string): Promise<boolean> {
  const text = await catchUpText(env, incidentId, userId);
  if (!text) return false;
  await buildRouterSlack(env).postEphemeral(channelId, userId, text).catch(() => {});
  await auditSlack(env, userId, "incident.catch_up", { type: "incident", id: incidentId }).catch(() => {});
  return true;
}
