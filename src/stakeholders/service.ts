/// <reference types="@cloudflare/workers-types" />
// App Home tab + stakeholder subscription.
//
//  - publishHomeView: renders and pushes the Home tab (recent incidents +
//    a stakeholder opt-in/opt-out button), called on `app_home_opened`.
//  - toggleStakeholder: flips the caller's subscription (from the Home button)
//    and re-publishes their Home tab.
//  - inviteStakeholdersToChannel: invites every subscriber to a new incident's
//    channel — wired into declareIncident so opting in once covers all FUTURE
//    incidents.
//
// Single-tenant / hard-coded process: one standing list, no per-incident
// invite config. See migrations/0010_stakeholders.sql.

import { fullResponseRequired } from "../status/severityScheme";
import { DRILLS_ONLY_NOTICE, isDrillsOnly } from "../incidents/drillsOnly";
import { selectableSeverities } from "../status/severityScheme";
import { severityGuide, slackSeverityRadioOption } from "../status/severityDefinitions";
import { activeRegions, parseRegions, readRegions, regionsMrkdwn } from "../incidents/regions";
import type { Env } from "../env";
import { auditSlack } from "../audit/log";
import { D1Db } from "../status/d1";
import type { SlackClient } from "../clients/slack";
import { StakeholderStore } from "./store";
import {
  SEVERITY_LABEL,
  isIncidentSeverity,
  INCIDENT_SEVERITIES,
  ROUTING_PATHS,
  ROUTING_PATH_LABEL,
  isRoutingPath,
  type IncidentSeverity,
  type IncidentStatus,
  type RoutingPath,
} from "../status/types";
import { declareIncident } from "../incidents/commands";
import { INCIDENT_NAME_MAX, isBareDrillTag } from "../incidents/drills";
import { visibleText } from "../incidents/visibleText";
import { escapeMrkdwn } from "../slack/escape";
import { setClientOverride, slackClientFor } from "../clients/deps";

// Test/bypass seam mirroring the roles service.
export function __setStakeholderSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("stakeholders", f);
}
function buildSlack(env: Env): SlackClient {
  return slackClientFor("stakeholders", env);
}

// Home-tab button that flips the caller's stakeholder subscription.
export const STAKEHOLDER_TOGGLE_ACTION = "stakeholder_toggle";

// Home-tab "Declare incident" button + the modal it opens.
export const DECLARE_ACTION = "declare_incident_open";
export const DECLARE_MODAL_CALLBACK = "declare_incident_modal";
// Block/action ids inside the declare modal (used to read view.state on submit).
const DECLARE_NAME_BLOCK = "declare_name_block";
const DECLARE_NAME_ACTION = "declare_name_input";
const DECLARE_SEV_BLOCK = "declare_sev_block";
export const DECLARE_SEV_ACTION = "declare_sev_select";
const DECLARE_PATH_BLOCK = "declare_path_block";
const DECLARE_PATH_ACTION = "declare_path_select";
const DECLARE_REGIONS_BLOCK = "declare_regions_block";
const DECLARE_REGIONS_ACTION = "declare_regions_select";

const STATUS_EMOJI: Record<IncidentStatus, string> = {
  investigating: "🔴",
  identified: "🟠",
  monitoring: "🟡",
  resolved: "🟢",
};

interface RecentIncidentRow {
  id: string;
  name: string;
  status: IncidentStatus;
  severity: IncidentSeverity;
  regions?: string | null;
  created_at: string;
  resolved_at: string | null;
  channel: string | null;
}

/** Load the most recent incidents (newest first) for the Home tab. */
async function recentIncidents(
  db: D1Db,
  limit = 10,
  drillsOnly = false,
): Promise<RecentIncidentRow[]> {
  return db.all<RecentIncidentRow>(
    "SELECT i.id, i.name, i.status, i.severity, i.regions, i.created_at, i.resolved_at, " +
      "c.channel AS channel " +
      "FROM incidents i " +
      "LEFT JOIN incident_channels c ON c.incident_id = i.id " +
      // Drills (E2E/practice) never show on anyone's Home tab, except in
      // drills-only mode (#547), where they are all there is (#550).
      "WHERE i.is_drill = ? " +
      "ORDER BY i.created_at DESC LIMIT ?",
    [drillsOnly ? 1 : 0, limit],
  );
}

/** Compact human date, e.g. "3 Sep, 21:33". Falls back to the raw ISO string. */
function fmtDate(iso: string): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  return new Date(t).toLocaleString("en-AU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** Build the App Home Block Kit view for one user. `notice` shows a transient
 * message (e.g. why an opt-out was refused). */
export function homeBlocks(
  incidents: RecentIncidentRow[],
  isStakeholder: boolean,
  appBaseUrl?: string,
  notice?: string,
  drillsOnly = false,
): unknown[] {
  const blocks: unknown[] = [
    {
      type: "header",
      text: { type: "plain_text", text: "🚨 Incident Management", emoji: true },
    },
  ];
  if (notice) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: notice }],
    });
  }
  if (drillsOnly) {
    // Drills-only mode (#547): say so up front, offer a drill instead of a
    // declare, and leave out the stakeholder button (it edits a real Slack group).
    blocks.push(
      { type: "section", text: { type: "mrkdwn", text: DRILLS_ONLY_NOTICE } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Start a drill", emoji: true },
            style: "primary",
            action_id: DECLARE_ACTION,
          },
        ],
      },
      { type: "divider" },
      { type: "header", text: { type: "plain_text", text: "Recent drills", emoji: true } },
    );
  } else {
    blocks.push(
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: isStakeholder
            ? "You're a *stakeholder*. You'll be added to every new incident channel."
            : "You're *not* a stakeholder. Opt in to be added to every new incident channel.",
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Declare incident", emoji: true },
            style: "danger",
            action_id: DECLARE_ACTION,
          },
          {
            type: "button",
            text: {
              type: "plain_text",
              text: isStakeholder
                ? "Stop being a stakeholder"
                : "Include me in future incidents",
              emoji: true,
            },
            style: isStakeholder ? undefined : "primary",
            action_id: STAKEHOLDER_TOGGLE_ACTION,
            value: isStakeholder ? "off" : "on",
          },
        ],
      },
      { type: "divider" },
      {
        type: "header",
        text: { type: "plain_text", text: "Recent incidents", emoji: true },
      },
    );
  }

  if (incidents.length === 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: drillsOnly
          ? "_No drills yet. Start one with *Start a drill* above, or `/drill <title>` in any channel._"
          : "_No incidents yet._",
      },
    });
    return blocks;
  }

  const base = appBaseUrl?.replace(/\/$/, "");
  for (const inc of incidents) {
    const when =
      inc.status === "resolved" && inc.resolved_at
        ? `resolved ${fmtDate(inc.resolved_at)}`
        : `opened ${fmtDate(inc.created_at)}`;
    // Primary link is the Slack channel: `<#Cxxx>` renders as a clickable
    // #channel mention that jumps straight into the incident channel. Fall back
    // to the dashboard deep-link (then plain bold) when the channel is unknown.
    const safeName = escapeMrkdwn(inc.name);
    let namePart: string;
    if (inc.channel) {
      namePart = `<#${inc.channel}> — ${safeName}`;
    } else if (base) {
      namePart = `<${base}/incidents/${inc.id}|${safeName}>`;
    } else {
      namePart = `*${safeName}*`;
    }
    // When we have BOTH a channel link and a dashboard, offer the dashboard as
    // a small secondary link so the web view is still reachable.
    const dashboardTail =
      inc.channel && base
        ? ` · <${base}/incidents/${inc.id}|dashboard ↗>`
        : "";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `${STATUS_EMOJI[inc.status]} ${namePart}\n` +
          `${SEVERITY_LABEL[inc.severity]} · ${regionsMrkdwn(readRegions(inc.regions))} · ${inc.status} · ${when}${dashboardTail}`,
      },
    });
  }

  return blocks;
}

/**
 * Is this user a stakeholder? Prefers the linked Stakeholders usergroup when
 * configured (membership lives in Slack), else the local opt-in list.
 */
async function isStakeholderNow(env: Env, userId: string): Promise<boolean> {
  const { stakeholdersUsergroupId, resolveTeam } = await import("../teams/service");
  const ug = stakeholdersUsergroupId(env);
  if (ug) {
    try {
      const team = await resolveTeam(env, "stakeholders");
      return team.members.includes(userId);
    } catch (e) {
      console.log(`[stakeholder] group read failed for ${ug}: ${String(e)} — falling back to local list`);
      /* fall through to the local list */
    }
  }
  return new StakeholderStore(new D1Db(env.DB)).isSubscribed(userId);
}

/** Render and publish a user's Home tab. Called on `app_home_opened`. An optional
 * `notice` surfaces a transient message (e.g. why a toggle was refused). */
export async function publishHomeView(env: Env, userId: string, notice?: string): Promise<void> {
  const db = new D1Db(env.DB);
  const [incidents, isStakeholder] = await Promise.all([
    recentIncidents(db, 10, isDrillsOnly(env)),
    isStakeholderNow(env, userId),
  ]);
  const drillsOnly = isDrillsOnly(env);
  const blocks = homeBlocks(incidents, isStakeholder, env.APP_BASE_URL, notice, drillsOnly);
  // Test env only (#552): keep what was published, so the E2E run can check
  // the Home tab (Slack can't read it back). Never written in production.
  if (env.DEPLOYMENT_ENV === "test") {
    await db.run(
      "INSERT INTO home_view_captures (slack_user_id, blocks, drills_only, published_at) VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) " +
        "ON CONFLICT(slack_user_id) DO UPDATE SET blocks = excluded.blocks, drills_only = excluded.drills_only, published_at = excluded.published_at",
      [userId, JSON.stringify(blocks), drillsOnly ? 1 : 0],
    ).catch(() => {});
  }
  await buildSlack(env).viewsPublish(userId, blocks);
}

/**
 * Flip the caller's stakeholder subscription, then re-publish their Home tab.
 * When a Stakeholders usergroup is configured (usergroups:write), the button
 * manages the Slack GROUP directly — the group is the single source of truth,
 * and it always keeps at least one member: a lone member's opt-out is refused
 * and the Home tab explains why. Otherwise it falls back to the local opt-in list.
 */
export async function toggleStakeholder(
  env: Env,
  userId: string,
  turnOn: boolean,
): Promise<void> {
  // Drills-only mode (#547): the button is hidden, and a stale click changes
  // nothing, so no real Slack group is ever written.
  if (isDrillsOnly(env)) {
    await publishHomeView(env, userId).catch(() => {});
    return;
  }
  const { setStakeholderMembership, stakeholdersUsergroupId } = await import("../teams/service");
  let notice: string | undefined;
  let handledByGroup = false;
  if (stakeholdersUsergroupId(env)) {
    try {
      const outcome = await setStakeholderMembership(env, userId, turnOn);
      if (outcome === "min_one") {
        notice =
          "⚠️ You're the only stakeholder — a group must always keep at least one. Add someone else first, then you can opt out.";
        handledByGroup = true; // group is authoritative; do NOT fall back to the local list
      } else if (outcome !== "unconfigured") {
        handledByGroup = true; // changed or noop — the group handled it
      }
    } catch {
      /* fall back to the local list below */
    }
  }
  if (!handledByGroup) {
    const store = new StakeholderStore(new D1Db(env.DB));
    if (turnOn) await store.subscribe(userId);
    else await store.unsubscribe(userId);
  }
  // Reflect the new state back in the Home tab. Best-effort.
  try {
    await publishHomeView(env, userId, notice);
  } catch {
    /* non-fatal */
  }
}

/**
 * Invite every standing stakeholder to a new incident's channel. Best-effort:
 * a Slack failure here must never fail the declare. Called from declareIncident.
 * Stakeholders come from TWO sources, unioned + de-duped:
 *   1. the Home-tab opt-in list (incident_stakeholders), and
 *   2. the linked Stakeholders Slack usergroup (TEAM_STAKEHOLDERS_USERGROUP).
 */
export async function inviteStakeholdersToChannel(
  env: Env,
  channelId: string,
): Promise<void> {
  const optIn = await new StakeholderStore(new D1Db(env.DB)).list();
  let groupMembers: string[] = [];
  try {
    const { resolveTeam } = await import("../teams/service");
    groupMembers = (await resolveTeam(env, "stakeholders")).members;
  } catch {
    /* non-fatal: opt-in list still invited */
  }
  const users = Array.from(new Set([...optIn, ...groupMembers]));
  if (users.length === 0) return;
  await buildSlack(env).inviteToChannel(channelId, users);
}

/** The declare modal's severity guide block (#582), replaced when the pick changes. */
export const DECLARE_SEV_GUIDE_BLOCK = "declare_sev_guide";

/**
 * Build the "Declare incident" modal view. Severity is radio buttons, each
 * with one short line; under them, one or two lines for the selected tier
 * only, rebuilt by views.update when the pick changes (#582).
 */
export function declareModalView(drillsOnly = false, selected: IncidentSeverity = "sev2"): unknown {
  const tiers = selectableSeverities();
  const sev = tiers.includes(selected) ? selected : tiers.includes("sev2") ? "sev2" : tiers[0];
  return {
    type: "modal",
    callback_id: DECLARE_MODAL_CALLBACK,
    // Read back when the view is rebuilt on a severity pick.
    private_metadata: JSON.stringify({ drillsOnly }),
    // Drills-only mode (#547): the same form starts a drill.
    title: { type: "plain_text", text: drillsOnly ? "Start a drill" : "Declare incident" },
    submit: { type: "plain_text", text: drillsOnly ? "Start drill" : "Declare" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      ...(drillsOnly ? [{ type: "context", elements: [{ type: "mrkdwn", text: DRILLS_ONLY_NOTICE }] }] : []),
      {
        type: "input",
        block_id: DECLARE_NAME_BLOCK,
        label: { type: "plain_text", text: "What's going on?" },
        element: {
          type: "plain_text_input",
          action_id: DECLARE_NAME_ACTION,
          // Slack enforces this in the modal: same limit as every other door (#348).
          max_length: INCIDENT_NAME_MAX,
          placeholder: {
            type: "plain_text",
            text: "e.g. Checkout returning 500s",
          },
        },
      },
      {
        type: "input",
        block_id: DECLARE_SEV_BLOCK,
        // A pick posts a block action, so the guide below can follow it.
        dispatch_action: true,
        label: { type: "plain_text", text: "Severity" },
        element: {
          type: "radio_buttons",
          action_id: DECLARE_SEV_ACTION,
          // initial_option must match an option exactly, description included.
          initial_option: slackSeverityRadioOption(sev),
          // The scheme's tiers, each marked Engineering or Support (#381),
          // with the team's short definition (#383).
          options: tiers.map(slackSeverityRadioOption),
        },
      },
      {
        type: "context",
        block_id: DECLARE_SEV_GUIDE_BLOCK,
        elements: [{ type: "mrkdwn", text: severityGuide(sev) }],
      },
      {
        type: "input",
        block_id: DECLARE_PATH_BLOCK,
        label: { type: "plain_text", text: "Response" },
        hint: { type: "plain_text", text: `Support-led: Support Lead only, nobody paged. ${fullResponseRequired()}` },
        element: {
          type: "static_select",
          action_id: DECLARE_PATH_ACTION,
          initial_option: {
            text: { type: "plain_text", text: ROUTING_PATH_LABEL.internal },
            value: "internal",
          },
          options: ROUTING_PATHS.map((p) => ({
            text: { type: "plain_text", text: ROUTING_PATH_LABEL[p] },
            value: p,
          })),
        },
      },
      {
        type: "input",
        block_id: DECLARE_REGIONS_BLOCK,
        optional: true,
        label: { type: "plain_text", text: "Affected regions" },
        hint: { type: "plain_text", text: "Leave empty if it affects every region." },
        element: {
          type: "multi_static_select",
          action_id: DECLARE_REGIONS_ACTION,
          placeholder: { type: "plain_text", text: "All regions" },
          options: activeRegions().map((r) => ({ text: { type: "plain_text", text: r.label }, value: r.id })),
        },
      },
    ],
  };
}

/**
 * A severity pick in the open declare modal (#582): rebuild it with that
 * tier's guide. Same block and action ids, so Slack keeps what was typed;
 * `hash` makes Slack drop this update if the view changed meanwhile.
 */
export async function refreshDeclareModal(
  env: Env,
  view: { id?: string; hash?: string; private_metadata?: string } | undefined,
  picked: string | undefined,
): Promise<boolean> {
  if (!view?.id || !picked || !isIncidentSeverity(picked)) return false;
  let drillsOnly = isDrillsOnly(env);
  try {
    drillsOnly = Boolean((JSON.parse(view.private_metadata || "{}") as { drillsOnly?: boolean }).drillsOnly) || drillsOnly;
  } catch {
    /* keep the deploy's mode */
  }
  const slack = buildSlack(env);
  if (!slack.viewsUpdate) return false;
  await slack.viewsUpdate(view.id, declareModalView(drillsOnly, picked), view.hash);
  return true;
}

/** Open the declare modal in response to the Home-tab button's trigger_id. */
export async function openDeclareModal(
  env: Env,
  triggerId: string,
): Promise<void> {
  await buildSlack(env).viewsOpen(triggerId, declareModalView(isDrillsOnly(env)));
}

// Shape of the parts of a view_submission payload we read.
interface DeclareSubmission {
  user?: { id?: string };
  view?: {
    callback_id?: string;
    state?: {
      values?: Record<
        string,
        Record<
          string,
          { value?: string; selected_option?: { value?: string }; selected_options?: { value?: string }[] }
        >
      >;
    };
  };
}

/** The title typed into the declare modal, without invisible edges. */
function declareModalName(payload: DeclareSubmission): string {
  return visibleText(payload.view?.state?.values?.[DECLARE_NAME_BLOCK]?.[DECLARE_NAME_ACTION]?.value);
}

/**
 * What is wrong with a submitted declare modal, as Slack's block_id → message
 * map, or undefined when it can go ahead. Answered in the ack, so the modal
 * stays open with everything still filled in (#577). No I/O: Slack waits on it.
 */
export function declareModalErrors(payload: DeclareSubmission): Record<string, string> | undefined {
  if (payload.view?.callback_id !== DECLARE_MODAL_CALLBACK) return undefined;
  const name = declareModalName(payload);
  if (!name) return { [DECLARE_NAME_BLOCK]: "Add a short title that says what's wrong. Nothing was declared." };
  // A bare drill tag ("[E2E]") is not a title either (#347).
  if (isBareDrillTag(name)) {
    return { [DECLARE_NAME_BLOCK]: "Add a short title after the tag, for example [DRILL] checkout is returning errors. Nothing was declared." };
  }
  return undefined;
}

/**
 * Handle the declare modal's submission: read the name + severity, declare the
 * incident (same path as Slack/web), then re-publish the submitter's Home tab
 * so the new incident shows immediately. Returns true if it was our modal.
 */
export async function submitDeclareModal(
  env: Env,
  payload: DeclareSubmission,
): Promise<boolean> {
  if (payload.view?.callback_id !== DECLARE_MODAL_CALLBACK) return false;
  const values = payload.view?.state?.values ?? {};
  const name = declareModalName(payload);
  const sev =
    values[DECLARE_SEV_BLOCK]?.[DECLARE_SEV_ACTION]?.selected_option?.value;
  const severity = (INCIDENT_SEVERITIES as readonly string[]).includes(sev ?? "")
    ? (sev as IncidentSeverity)
    : undefined;
  const pathVal =
    values[DECLARE_PATH_BLOCK]?.[DECLARE_PATH_ACTION]?.selected_option?.value;
  const routingPath: RoutingPath | undefined = isRoutingPath(pathVal) ? pathVal : undefined;
  const regions = parseRegions(
    (values[DECLARE_REGIONS_BLOCK]?.[DECLARE_REGIONS_ACTION]?.selected_options ?? []).map((o) => o.value),
  );

  // Already refused in the ack (declareModalErrors); never declare one anyway.
  if (!declareModalErrors(payload)) {
    const { incidentId, duplicate } = await declareIncident(env, name, undefined, severity, routingPath, {
      declaredBy: payload.user?.id,
      regions,
      dedupe: true,
      // Drills-only mode (#547): the modal starts a drill.
      ...(isDrillsOnly(env) ? { drill: true } : {}),
    });
    // A repeat of a just-declared title joins the declarer to that incident
    // instead of opening a second one (#147); nothing new to audit.
    if (!duplicate) await auditSlack(env, payload.user?.id, "incident.declare", { type: "incident", id: incidentId }, {
      severity: severity ?? null,
      routing_path: routingPath ?? null,
      regions,
      via: "modal",
    });
  }

  // Refresh the submitter's Home tab so the new incident appears.
  const userId = payload.user?.id;
  if (userId) {
    try {
      await publishHomeView(env, userId);
    } catch {
      /* non-fatal */
    }
  }
  return true;
}
