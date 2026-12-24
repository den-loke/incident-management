/// <reference types="@cloudflare/workers-types" />
// Incident roles service: posts the claim-buttons panel to the incident channel
// and applies a claim from a Slack button press. See ROADMAP.md.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { SlackClient } from "../clients/slack";
import { RoleStore } from "./store";
import { INCIDENT_ROLES, ROLE_LABEL, type IncidentRole } from "./types";
import {
  RESPONSE_LABEL,
  ROUTE_REASON_LABEL,
  responseFor,
  type IncidentSeverity,
  type RoutingPath,
} from "../status/types";
import { isIncidentResolved, resolvedNotice } from "../incidents/openGuard";
import { setClientOverride, slackClientFor } from "../clients/deps";

// Which roles apply (hard-coded — see ROADMAP routing paths, #366): a Full
// response (internal, or any incident at SEV1/SEV2) has both roles; a
// Support-led incident (external or support at SEV3) only the Customer
// Support Lead.
export function rolesFor(
  path: RoutingPath | null | undefined,
  severity: IncidentSeverity | null | undefined,
): readonly IncidentRole[] {
  return responseFor(path, severity) === "full" ? INCIDENT_ROLES : (["customer_support_lead"] as const);
}

/** Button on a refused Engineering Lead claim: switch to Full response and take the role (#366). */
export const FULL_AND_TAKE_EL_ACTION = "route_full_take_el";

// Test/bypass seam mirroring the DO's client injection.
export function __setRolesSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("roles", f);
}
function buildSlack(env: Env): SlackClient {
  return slackClientFor("roles", env);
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
  severity: IncidentSeverity | null = null,
): Promise<void> {
  const db = new D1Db(env.DB);
  const roles = rolesFor(routingPath, severity);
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

/**
 * Add someone who claimed a role outside Slack (the web "Take" button) to the
 * incident channel, so the lead of an incident is never someone who can't see
 * it (#481). In Slack the claim buttons live in the channel, so that path
 * never needs this. Best-effort: the claim already stands if Slack fails.
 */
export async function inviteClaimer(env: Env, channelId: string, slackUserId: string): Promise<void> {
  if (!channelId) return;
  try {
    await buildSlack(env).inviteToChannel(channelId, [slackUserId]);
  } catch {
    /* non-fatal: the channel is public, so they can still join by hand */
  }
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
  const reason = ROUTE_REASON_LABEL[path];
  const what = `${RESPONSE_LABEL.support_led}${reason ? ` (${reason})` : ""}`;
  return `This incident is ${what}, so it has no ${ROLE_LABEL[role]}. Only the Customer Support Lead can be claimed.`;
}

/** The refused-claim reply, offering to switch to Full response and take the role (#366). */
export function notApplicableBlocks(role: IncidentRole, path: RoutingPath = "external"): unknown[] {
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: notApplicableText(role, path) } }];
  if (role === "engineering_lead") {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: `Switch to ${RESPONSE_LABEL.full} and take ${ROLE_LABEL[role]}` },
          action_id: FULL_AND_TAKE_EL_ACTION,
          value: "internal",
          style: "primary",
        },
      ],
    });
  }
  return blocks;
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
  const path = await db.get<{ routing_path: RoutingPath | null; severity: IncidentSeverity | null }>(
    "SELECT routing_path, severity FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!rolesFor(path?.routing_path ?? "internal", path?.severity).includes(role)) {
    try {
      const p = path?.routing_path ?? "external";
      await buildSlack(env).postEphemeralBlocks(channelId, slackUserId, notApplicableText(role, p), notApplicableBlocks(role, p));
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

  if (outcome.kind === "claimed") {
    // The first holder of a role goes on the timeline too (#602).
    const { recordTimelineEvent } = await import("../incidents/store");
    await recordTimelineEvent(env, incidentId, `${ROLE_LABEL[role]} taken by <@${slackUserId}>.`);
  }
  if (outcome.kind === "takeover") {
    // Record the hand-off on the timeline (web Activity + post-mortem draft)
    // at the incident's current status. Best-effort: never lose the claim.
    try {
      const inc = await db.get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
      if (inc) {
        await db.run(
          "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES (?, ?, ?, ?, ?, 'event')",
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
