import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveTeam,
  resolveTeams,
  isTeamMember,
  type UsergroupClient,
} from "../src/teams/service";
import type { Env } from "../src/env";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { __setDeps } from "../src/clients/deps";

const SECRET = "e2e-signing-secret";
const TEAM = "T_E2E";

function fakeClient(map: Record<string, string[]>): UsergroupClient {
  return {
    listUsers: async (id) => map[id] ?? [],
    setUsers: async (id, users) => {
      map[id] = users;
    },
  };
}
function baseEnv(overrides: Partial<Env> = {}): Env {
  return { ...(env as unknown as Env), ...overrides };
}

afterEach(() => __setDeps({ usergroups: undefined }));

describe("linked Slack-group teams (service)", () => {
  it("resolves a configured team to its usergroup members", async () => {
    const ug = fakeClient({ S_ENG: ["U1", "U2"] });
    __setDeps({ usergroups: () => ug });
    const t = await resolveTeam(baseEnv({ TEAM_ENGINEERING_USERGROUP: "S_ENG" }), "engineering");
    expect(t.configured).toBe(true);
    expect(t.usergroup_id).toBe("S_ENG");
    expect(t.members).toEqual(["U1", "U2"]);
    expect(t.label).toBe("Engineering");
  });

  it("an unconfigured team resolves to an empty roster, configured:false, no lookup", async () => {
    let called = false;
    __setDeps({ usergroups: () => ({ listUsers: async () => { called = true; return []; }, setUsers: async () => {} }) });
    const t = await resolveTeam(baseEnv({ TEAM_SUPPORT_USERGROUP: undefined }), "support");
    expect(t.configured).toBe(false);
    expect(t.members).toEqual([]);
    expect(called).toBe(false); // never calls Slack when unconfigured
  });

  it("swallows a Slack lookup failure to an empty roster (best-effort)", async () => {
    __setDeps({ usergroups: () => ({ listUsers: async () => { throw new Error("slack usergroups.users.list failed: fatal"); }, setUsers: async () => {} }) });
    const t = await resolveTeam(baseEnv({ TEAM_ENGINEERING_USERGROUP: "S_ENG" }), "engineering");
    expect(t.configured).toBe(true);
    expect(t.members).toEqual([]); // failure → empty, not thrown
  });

  it("setStakeholderMembership adds/removes on the group, no-ops, and guards empty", async () => {
    const { setStakeholderMembership, stakeholdersUsergroupId } = await import("../src/teams/service");
    const map: Record<string, string[]> = { S_STK: ["U1", "U2"] };
    __setDeps({ usergroups: () => ({ listUsers: async (id) => map[id] ?? [], setUsers: async (id, u) => { map[id] = u; } }) });
    const e = baseEnv({ TEAM_STAKEHOLDERS_USERGROUP: "S_STK" });
    expect(stakeholdersUsergroupId(e)).toBe("S_STK");

    // add a new member
    expect(await setStakeholderMembership(e, "U3", true)).toBe("changed");
    expect(map.S_STK.sort()).toEqual(["U1", "U2", "U3"]);
    // adding an existing member is a no-op
    expect(await setStakeholderMembership(e, "U1", true)).toBe("noop");
    // remove a member
    expect(await setStakeholderMembership(e, "U3", false)).toBe("changed");
    expect(map.S_STK.sort()).toEqual(["U1", "U2"]);
    // removing down to empty is refused — a group must keep at least one member
    map.S_STK = ["U1"];
    expect(await setStakeholderMembership(e, "U1", false)).toBe("min_one");
    expect(map.S_STK).toEqual(["U1"]); // unchanged
  });

  it("setStakeholderMembership is unconfigured when the group is unset", async () => {
    const { setStakeholderMembership } = await import("../src/teams/service");
    __setDeps({ usergroups: () => ({ listUsers: async () => [], setUsers: async () => {} }) });
    expect(await setStakeholderMembership(baseEnv({ TEAM_STAKEHOLDERS_USERGROUP: undefined }), "U1", true)).toBe("unconfigured");
  });

  it("resolveTeams returns all three fixed teams; isTeamMember checks membership", async () => {
    const ug = fakeClient({ S_ENG: ["U1"], S_SUP: ["U9"], S_STK: ["U5"] });
    __setDeps({ usergroups: () => ug });
    const e = baseEnv({ TEAM_ENGINEERING_USERGROUP: "S_ENG", TEAM_SUPPORT_USERGROUP: "S_SUP", TEAM_STAKEHOLDERS_USERGROUP: "S_STK" });
    const teams = await resolveTeams(e);
    expect(teams.map((t) => t.key)).toEqual(["engineering", "support", "stakeholders"]);
    expect(await isTeamMember(e, "engineering", "U1")).toBe(true);
    expect(await isTeamMember(e, "engineering", "U9")).toBe(false);
    expect(await isTeamMember(e, "support", "U9")).toBe(true);
    expect(await isTeamMember(e, "stakeholders", "U5")).toBe(true);
  });
});

describe("GET /api/teams route", () => {
  it("requires a session, then returns the teams array", async () => {
    const ug = fakeClient({ S_ENG_E2E: ["U_A", "U_B"] });
    __setDeps({ usergroups: () => ug });
    expect((await SELF.fetch("https://x/api/teams")).status).toBe(401);
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: TEAM, name: "Den" }), SECRET)}`;
    const res = await SELF.fetch("https://x/api/teams", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { teams: { key: string; members: string[]; configured: boolean }[]; stakeholder_optins: string[] };
    const eng = body.teams.find((t) => t.key === "engineering")!;
    expect(eng.configured).toBe(true); // TEAM_ENGINEERING_USERGROUP bound in vitest.config
    expect(eng.members).toEqual(["U_A", "U_B"]);
    const sup = body.teams.find((t) => t.key === "support")!;
    expect(sup.configured).toBe(false); // no support usergroup bound
    expect(body.teams.find((t) => t.key === "stakeholders")).toBeTruthy(); // third team present
    expect(Array.isArray(body.stakeholder_optins)).toBe(true); // opt-in list included
  });
});

describe("app-managed fallback when the Slack group is unusable", () => {
  const gone: UsergroupClient = {
    listUsers: async () => {
      throw new Error("slack usergroups.users.list failed: no_such_subteam");
    },
    setUsers: async () => {
      throw new Error("slack usergroups.users.update failed: no_such_subteam");
    },
  };

  it("a deactivated group (no_such_subteam) falls back to the app list, which can be edited", async () => {
    const { setTeamMember } = await import("../src/teams/service");
    __setDeps({ usergroups: () => gone });
    const e = baseEnv({ TEAM_SUPPORT_USERGROUP: "S_SUP_GONE" });
    let t = await resolveTeam(e, "support");
    expect(t.source).toBe("app");
    expect(t.members).toEqual([]);

    expect(await setTeamMember(e, "support", "U_SUP1", true)).toBe("changed");
    expect(await setTeamMember(e, "support", "U_SUP1", true)).toBe("noop");
    t = await resolveTeam(e, "support");
    expect(t.members).toEqual(["U_SUP1"]);
    expect(t.configured).toBe(true);
    expect(await isTeamMember(e, "support", "U_SUP1")).toBe(true);

    expect(await setTeamMember(e, "support", "U_SUP1", false)).toBe("changed");
    expect((await resolveTeam(e, "support")).members).toEqual([]);
  });

  it("an unlinked team uses the app list; it is unconfigured until it has members", async () => {
    const { setTeamMember } = await import("../src/teams/service");
    const e = baseEnv({ TEAM_ENGINEERING_USERGROUP: undefined });
    expect((await resolveTeam(e, "engineering")).configured).toBe(false);
    await setTeamMember(e, "engineering", "U_ENG_APP", true);
    const t = await resolveTeam(e, "engineering");
    expect(t).toMatchObject({ source: "app", configured: true, members: ["U_ENG_APP"] });
    await setTeamMember(e, "engineering", "U_ENG_APP", false);
  });

  it("stakeholders fall back to the Home-tab opt-in list", async () => {
    const { setTeamMember } = await import("../src/teams/service");
    const { StakeholderStore } = await import("../src/stakeholders/store");
    const { D1Db } = await import("../src/status/d1");
    __setDeps({ usergroups: () => gone });
    const e = baseEnv({ TEAM_STAKEHOLDERS_USERGROUP: "S_STK_GONE" });
    await setTeamMember(e, "stakeholders", "U_STK_APP", true);
    expect(await new StakeholderStore(new D1Db(e.DB)).isSubscribed("U_STK_APP")).toBe(true);
    expect((await resolveTeam(e, "stakeholders")).members).toContain("U_STK_APP");
    await setTeamMember(e, "stakeholders", "U_STK_APP", false);
  });

  it("a transient Slack error does NOT swap in the app list", async () => {
    const { setTeamMember } = await import("../src/teams/service");
    await setTeamMember(baseEnv({ TEAM_ENGINEERING_USERGROUP: undefined }), "engineering", "U_STALE", true);
    __setDeps({ usergroups: () => ({ listUsers: async () => { throw new Error("slack usergroups.users.list failed: ratelimited"); }, setUsers: async () => {} }) });
    const t = await resolveTeam(baseEnv({ TEAM_ENGINEERING_USERGROUP: "S_ENG" }), "engineering");
    expect(t.source).toBe("slack");
    expect(t.members).toEqual([]);
    __setDeps({ usergroups: undefined });
    await setTeamMember(baseEnv({ TEAM_ENGINEERING_USERGROUP: undefined }), "engineering", "U_STALE", false);
  });

  it("refuses app-list edits while a readable Slack group manages the team", async () => {
    const { setTeamMember } = await import("../src/teams/service");
    const ug = fakeClient({ S_ENG: ["U1"] });
    __setDeps({ usergroups: () => ug });
    expect(await setTeamMember(baseEnv({ TEAM_ENGINEERING_USERGROUP: "S_ENG" }), "engineering", "U2", true)).toBe("slack_managed");
  });

  it("roster sync works from an app-managed Engineering team", async () => {
    const { setTeamMember } = await import("../src/teams/service");
    const { syncRosterFromEngineering } = await import("../src/oncall/roster");
    __setDeps({ usergroups: () => gone });
    const e = baseEnv({ TEAM_ENGINEERING_USERGROUP: "S_ENG_GONE" });
    const { removeResponder } = await import("../src/oncall/roster");
    await setTeamMember(e, "engineering", "UROSTERAPP1", true);
    const res = await syncRosterFromEngineering(e);
    expect(res.reason).toBeUndefined();
    expect(res.responders.map((r) => r.id)).toContain("UROSTERAPP1");
    // clean up shared storage (isolatedStorage is off)
    await setTeamMember(e, "engineering", "UROSTERAPP1", false);
    await removeResponder(e, "UROSTERAPP1");
  });
});

describe("POST/DELETE /api/teams/:key/members", () => {
  const cookie = async () =>
    `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: TEAM, name: "Den" }), SECRET)}`;

  it("requires a session", async () => {
    const res = await SELF.fetch("https://x/api/teams/support/members", { method: "POST", body: JSON.stringify({ user_id: "UXTEST001" }) });
    expect(res.status).toBe(401);
  });

  it("adds and removes on an unlinked team, validates input, and 409s on a Slack-managed team", async () => {
    const c = await cookie();
    const post = (team: string, user_id: string) =>
      SELF.fetch(`https://x/api/teams/${team}/members`, { method: "POST", headers: { Cookie: c, "content-type": "application/json" }, body: JSON.stringify({ user_id }) });
    expect((await post("nope", "UXTEST001")).status).toBe(404);
    expect((await post("support", "<!channel>")).status).toBe(400);
    expect((await post("support", "UAPITEST01")).status).toBe(200); // support is unlinked in vitest.config

    let body = (await (await SELF.fetch("https://x/api/teams", { headers: { Cookie: c } })).json()) as { teams: { key: string; members: string[]; source: string }[] };
    expect(body.teams.find((t) => t.key === "support")).toMatchObject({ source: "app", members: ["UAPITEST01"] });

    const del = await SELF.fetch("https://x/api/teams/support/members/UAPITEST01", { method: "DELETE", headers: { Cookie: c } });
    expect(del.status).toBe(200);
    body = (await (await SELF.fetch("https://x/api/teams", { headers: { Cookie: c } })).json()) as typeof body;
    expect(body.teams.find((t) => t.key === "support")!.members).toEqual([]);

    const ug = fakeClient({ S_ENG_E2E: ["U_A"] });

    __setDeps({ usergroups: () => ug });
    expect((await post("engineering", "UBTEST001")).status).toBe(409);
  });
});
