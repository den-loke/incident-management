/// <reference types="@cloudflare/workers-types" />
// Response teams = linked Slack user groups. See ROADMAP → "Response teams =
// linked Slack user groups (NOT a team-management UI)".
//
// incident.io has a Teams management surface (create teams, add/remove members).
// We are single-tenant and Slack-native: a "team" is just a pointer to a Slack
// **user group** whose membership is managed IN SLACK. We store one usergroup id
// per fixed team (Engineering, Support) as config and resolve eligible members on
// demand via `usergroups.users.list`.
//
// Fallback: when a team's group is unset, deleted or deactivated (Slack's free
// plan deactivates user groups; usergroups.users.list then says
// `no_such_subteam`), the team resolves from an app-managed list instead:
// `team_members` for engineering/support, the Home-tab opt-in list for
// stakeholders. A readable linked group always wins; the app list is never
// used to paper over a transient Slack error.

import type { Env } from "../env";
import { D1Db } from "../status/d1";

export type TeamKey = "engineering" | "support" | "stakeholders";

export interface Team {
  key: TeamKey;
  label: string;
  usergroup_id: string | null; // configured Slack usergroup id, or null if unset
  members: string[]; // Slack user ids (empty when unconfigured or on lookup failure)
  configured: boolean; // a Slack group is linked, or the app-managed list is in use
  /** Where `members` came from: the linked Slack group, or the app-managed fallback list. */
  source: "slack" | "app";
}

/** Minimal Slack surface this module needs — injectable for tests. */
export interface UsergroupClient {
  /** Slack usergroups.users.list → member user ids for a usergroup. */
  listUsers(usergroupId: string): Promise<string[]>;
  /** Slack usergroups.users.update → replace the usergroup's full member list. */
  setUsers(usergroupId: string, userIds: string[]): Promise<void>;
}

const SLACK_API = "https://slack.com/api";

class WebApiUsergroupClient implements UsergroupClient {
  constructor(private readonly botToken: string) {}
  // Slack's usergroups.* methods reject a JSON body (→ invalid_arguments); they
  // require application/x-www-form-urlencoded params. (Unlike chat.postMessage,
  // which does accept JSON.) So encode args as a form body.
  private async call<T>(method: string, params: Record<string, string>): Promise<T> {
    const res = await fetch(`${SLACK_API}/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.botToken}`,
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: new URLSearchParams(params).toString(),
    });
    const data = (await res.json()) as { ok: boolean; error?: string } & Record<string, unknown>;
    if (!data.ok) throw new Error(`slack ${method} failed: ${data.error}`);
    return data as T;
  }
  async listUsers(usergroupId: string): Promise<string[]> {
    const data = await this.call<{ users?: string[] }>("usergroups.users.list", { usergroup: usergroupId });
    return data.users ?? [];
  }
  async setUsers(usergroupId: string, userIds: string[]): Promise<void> {
    // Slack requires a non-empty list; usergroups.users.update can't empty a
    // group. Callers guard against that (a group with one member stays).
    await this.call("usergroups.users.update", { usergroup: usergroupId, users: userIds.join(",") });
  }
}

// Test seam: override the usergroup client (mirrors the other __set*Client seams).
let clientOverride: UsergroupClient | null = null;
export function __setUsergroupClient(client: UsergroupClient | null): void {
  clientOverride = client;
}
function clientFor(env: Env): UsergroupClient {
  return clientOverride ?? new WebApiUsergroupClient(env.SLACK_BOT_TOKEN);
}

const TEAM_LABELS: Record<TeamKey, string> = {
  engineering: "Engineering",
  support: "Customer Support",
  stakeholders: "Stakeholders",
};

function usergroupIdFor(env: Env, key: TeamKey): string | null {
  const id =
    key === "engineering"
      ? env.TEAM_ENGINEERING_USERGROUP
      : key === "support"
        ? env.TEAM_SUPPORT_USERGROUP
        : env.TEAM_STAKEHOLDERS_USERGROUP;
  return id && id.trim() ? id.trim() : null;
}

/** True when Slack says the group doesn't exist (deleted, or deactivated on a free plan). */
function isGroupGone(e: unknown): boolean {
  return /no_such_subteam/.test(String(e));
}

/** App-managed fallback members for a team. */
async function appMembers(env: Env, key: TeamKey): Promise<string[]> {
  const db = new D1Db(env.DB);
  if (key === "stakeholders") {
    const { StakeholderStore } = await import("../stakeholders/store");
    return new StakeholderStore(db).list();
  }
  const rows = await db.all<{ slack_user_id: string }>(
    "SELECT slack_user_id FROM team_members WHERE team_key = ? ORDER BY created_at",
    [key],
  );
  return rows.map((r) => r.slack_user_id);
}

/**
 * Resolve one team. A linked, readable Slack group is the source of truth. When
 * no group is linked, or Slack says the group is gone (`no_such_subteam`), the
 * team falls back to the app-managed list (`source: "app"`). Any other Slack
 * failure is swallowed to an empty roster (best-effort read; eligibility should
 * not hard-fail incident flows), so a blip never swaps in a stale app list.
 */
export async function resolveTeam(env: Env, key: TeamKey): Promise<Team> {
  const usergroup_id = usergroupIdFor(env, key);
  const base: Team = { key, label: TEAM_LABELS[key], usergroup_id, members: [], configured: usergroup_id !== null, source: "slack" };
  if (usergroup_id) {
    try {
      base.members = await clientFor(env).listUsers(usergroup_id);
      return base;
    } catch (e) {
      // best-effort: leave members empty on failure, but surface why in logs.
      console.log(`[teams] listUsers(${usergroup_id}) failed for ${key}: ${String(e)}`);
      if (!isGroupGone(e)) return base;
    }
  }
  // No usable Slack group → the app-managed list.
  base.source = "app";
  base.members = await appMembers(env, key);
  base.configured = usergroup_id !== null || base.members.length > 0;
  return base;
}

export type TeamMemberOutcome = "changed" | "noop" | "slack_managed";

/**
 * Add/remove a user on a team's APP-MANAGED list. Refused (`slack_managed`) while
 * the team resolves from a readable Slack group: membership then lives in Slack.
 */
export async function setTeamMember(
  env: Env,
  key: TeamKey,
  userId: string,
  member: boolean,
): Promise<TeamMemberOutcome> {
  const team = await resolveTeam(env, key);
  if (team.source === "slack" && team.usergroup_id) return "slack_managed";
  if (team.members.includes(userId) === member) return "noop";
  const db = new D1Db(env.DB);
  if (key === "stakeholders") {
    const { StakeholderStore } = await import("../stakeholders/store");
    const store = new StakeholderStore(db);
    if (member) await store.subscribe(userId);
    else await store.unsubscribe(userId);
  } else if (member) {
    await db.run("INSERT OR IGNORE INTO team_members (team_key, slack_user_id) VALUES (?, ?)", [key, userId]);
  } else {
    await db.run("DELETE FROM team_members WHERE team_key = ? AND slack_user_id = ?", [key, userId]);
  }
  return "changed";
}

/** Narrow an untrusted string to a TeamKey. */
export function isTeamKey(v: unknown): v is TeamKey {
  return v === "engineering" || v === "support" || v === "stakeholders";
}

/** All fixed teams, resolved. Used by the web Teams view. */
export async function resolveTeams(env: Env): Promise<Team[]> {
  // In parallel: each team is a separate round trip (Slack or D1).
  return Promise.all([resolveTeam(env, "engineering"), resolveTeam(env, "support"), resolveTeam(env, "stakeholders")]);
}

/** Is a Slack user a member of the given team's linked group? False when unconfigured. */
export async function isTeamMember(env: Env, key: TeamKey, userId: string): Promise<boolean> {
  const team = await resolveTeam(env, key);
  return team.members.includes(userId);
}

/** The configured Stakeholders usergroup id, or null when unset. */
export function stakeholdersUsergroupId(env: Env): string | null {
  return usergroupIdFor(env, "stakeholders");
}

export type StakeholderWriteOutcome =
  | "changed" // membership added/removed
  | "noop" // already in the desired state
  | "min_one" // removal refused: would empty the group; at least one member must remain
  | "unconfigured"; // no stakeholders usergroup set

/**
 * Add or remove a user from the Stakeholders Slack usergroup (needs the
 * `usergroups:write` scope). Read-modify-write on the current member list.
 * A group must ALWAYS keep at least one member (Slack can't store an empty
 * usergroup, and policy: every response group stays staffed), so a removal that
 * would empty it is refused with `min_one` — the caller tells the user why.
 */
export async function setStakeholderMembership(
  env: Env,
  userId: string,
  member: boolean,
): Promise<StakeholderWriteOutcome> {
  const usergroup = stakeholdersUsergroupId(env);
  if (!usergroup) return "unconfigured";
  const client = clientFor(env);
  const current = await client.listUsers(usergroup);
  const has = current.includes(userId);
  if (member === has) return "noop";
  const next = member ? [...current, userId] : current.filter((u) => u !== userId);
  if (next.length === 0) return "min_one"; // must keep at least one member
  await client.setUsers(usergroup, next);
  return "changed";
}
