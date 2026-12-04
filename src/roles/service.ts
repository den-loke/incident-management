/// <reference types="@cloudflare/workers-types" />
// Incident roles service: posts the claim-buttons panel to the incident channel
// and applies a claim from a Slack button press. See ROADMAP.md.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { SlackClient } from "../clients/slack";
import { WebApiSlackClient } from "../clients/slack";
import { FakeSlackClient } from "../clients/fakeSlack";
import { RoleStore } from "./store";
import { INCIDENT_ROLES, ROLE_LABEL, type IncidentRole } from "./types";
import type { RoutingPath } from "../status/types";
import { isIncidentResolved, resolvedNotice } from "../incidents/openGuard";

// Which roles apply per routing path (hard-coded — see ROADMAP routing paths).
// internal = full response (both roles). external (upstream/partner) and
// support (minor, no Engineering, #202) = only the Customer Support Lead.
export function rolesForPath(path: RoutingPath): readonly IncidentRole[] {
  return path === "internal" ? INCIDENT_ROLES : (["customer_support_lead"] as const);
}

// Test/bypass seam mirroring the DO's client injection.
let slackOverride: ((env: Env) => SlackClient) | undefined;
export function __setRolesSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  slackOverride = f;
}
function buildSlack(env: Env): SlackClient {
  if (slackOverride) return slackOverride(env);
  if (env.AUTH_MODE === "bypass") return new FakeSlackClient(true);
  return new WebApiSlackClient(env.SLACK_BOT_TOKEN);
}

// action_id encodes the role to claim: "claim_role:<role>".
export const CLAIM_ACTION_PREFIX = "claim_role:";

/** Build the Block Kit panel: a line per role holder + a Take button each.
 * `roles` is the set applicable to the incident's routing path. */
export function rolesBlocks(
  holders: Partial<Record<IncidentRole, string>>,
  roles: readonly IncidentRole[] = INCIDENT_ROLES,
): unknown[] {
  const lines = roles.map((role) => {
    const who = holders[role];
    return `*${ROLE_LABEL[role]}:* ${who ? `<@${who}>` : "_unassigned_"}`;
  }).join("\n");

  return [
    { type: "section", text: { type: "mrkdwn", text: `*Incident roles*\n${lines}` } },
    {
      type: "actions",
      elements: roles.map((role) => ({
        type: "button",
        text: { type: "plain_text", text: `Take ${ROLE_LABEL[role]}` },
        action_id: `${CLAIM_ACTION_PREFIX}${role}`,
        value: role,
      })),
    },
  ];
}

/** Fallback text for the roles panel (shown where blocks aren't rendered). */
function rolesText(
  holders: Partial<Record<IncidentRole, string>>,
  roles: readonly IncidentRole[] = INCIDENT_ROLES,
): string {
  return roles.map(
    (role) => `${ROLE_LABEL[role]}: ${holders[role] ? `<@${holders[role]}>` : "unassigned"}`,
  ).join(" · ");
}

async function holdersMap(
  db: D1Db,
  incidentId: string,
): Promise<Partial<Record<IncidentRole, string>>> {
  const rows = await new RoleStore(db).list(incidentId);
  const m: Partial<Record<IncidentRole, string>> = {};
  for (const r of rows) m[r.role] = r.slack_user_id;
  return m;
}

/** Post the roles panel (with current holders) to an incident's channel. The
 * routing path decides which roles the panel offers (external = Support only). */
export async function postRolesPanel(
  env: Env,
  incidentId: string,
  channelId: string,
  routingPath: RoutingPath = "internal",
): Promise<void> {
  const db = new D1Db(env.DB);
  const roles = rolesForPath(routingPath);
  const holders = await holdersMap(db, incidentId);
  const blocks = rolesBlocks(holders, roles);
  let text = rolesText(holders, roles);
  // Slack → web deep link back to the dashboard incident view, when configured.
  if (env.APP_BASE_URL) {
    const url = `${env.APP_BASE_URL.replace(/\/$/, "")}/incidents/${incidentId}`;
    text += `\nView in dashboard: ${url}`;
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `<${url}|View this incident in the dashboard ↗>` }],
    });
  }
  await buildSlack(env).postBlocks(channelId, text, blocks);
}

/** What a claim did: first claim, takeover from someone else, or a repeat. */
export type ClaimOutcome =
  | { kind: "claimed" }
  | { kind: "takeover"; previous: string }
  | { kind: "unchanged" }
  /** Refused: the incident's routing path has no such role (#160). */
  | { kind: "not_applicable" }
  /** Refused: the incident is resolved, so its roles are part of the closed record (#238). */
  | { kind: "resolved" };

/** Ephemeral reply to a claim the routing path doesn't use. Exported for tests. */
export function notApplicableText(role: IncidentRole, path: RoutingPath = "external"): string {
  const what = path === "support" ? "a Support-only incident" : "an external incident";
  return `This is ${what}, so it has no ${ROLE_LABEL[role]}. Only the Customer Support Lead can be claimed.`;
}

/** Channel line for a takeover. Exported for tests. */
export function takeoverText(role: IncidentRole, from: string, to: string): string {
  return `:arrows_counterclockwise: <@${to}> took over *${ROLE_LABEL[role]}* from <@${from}>.`;
}

/**
 * Apply a role claim from a Slack button press: assign the role, then refresh
 * the pinned dashboard so the channel reflects the new holder. Taking a role
 * someone else holds is said out loud (a channel line that pings the previous
 * holder, plus a timeline entry), so a handover is never silent (#145).
 */
export async function claimRole(
  env: Env,
  incidentId: string,
  channelId: string,
  role: IncidentRole,
  slackUserId: string,
): Promise<ClaimOutcome> {
  const db = new D1Db(env.DB);
  if (await isIncidentResolved(env, incidentId)) {
    try {
      await buildSlack(env).postEphemeral(channelId, slackUserId, resolvedNotice(incidentId));
    } catch {
      /* non-fatal */
    }
    return { kind: "resolved" };
  }
  // Only roles the incident's routing path uses can be claimed: an external
  // incident has no Engineering Lead, so an old card's button (or a forged
  // click) must not give it one the Slack card then hides (#160).
  const path = await db.get<{ routing_path: RoutingPath | null }>(
    "SELECT routing_path FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!rolesForPath(path?.routing_path ?? "internal").includes(role)) {
    try {
      await buildSlack(env).postEphemeral(channelId, slackUserId, notApplicableText(role, path?.routing_path ?? "external"));
    } catch {
      /* non-fatal */
    }
    return { kind: "not_applicable" };
  }
  // The claim itself (source of truth) must always persist.
  const { previous, changed } = await new RoleStore(db).assign(incidentId, role, slackUserId);
  // Same person clicking again: nothing changed, so no edit and no noise.
  if (!changed) return { kind: "unchanged" };
  const outcome: ClaimOutcome = previous ? { kind: "takeover", previous } : { kind: "claimed" };

  if (outcome.kind === "takeover") {
    // Record the hand-off on the timeline (web Activity + post-mortem draft)
    // at the incident's current status. Best-effort: never lose the claim.
    try {
      const inc = await db.get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
      if (inc) {
        await db.run(
          "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, ?, ?, ?)",
          [
            `iu_${crypto.randomUUID()}`,
            incidentId,
            `${ROLE_LABEL[role]} handed over from <@${outcome.previous}> to <@${slackUserId}>.`,
            inc.status,
            new Date().toISOString(),
          ],
        );
      }
    } catch {
      /* non-fatal */
    }
  }

  // Refreshing the pinned dashboard is cosmetic — never let a Slack failure
  // lose the claim. Updates the single card in place (no new panel posted).
  try {
    const { refreshDashboard, announceInChannel } = await import("../incidents/dashboard");
    await refreshDashboard(env, incidentId);
    if (outcome.kind === "takeover") {
      await announceInChannel(env, incidentId, takeoverText(role, outcome.previous, slackUserId));
    }
  } catch {
    /* non-fatal */
  }
  return outcome;
}
