import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { addResponder, updateResponder, removeResponder, reorderResponders, listResponders } from "../src/oncall/roster";
import { __setDirectoryFetch } from "../src/slack/directory";
import type { Env } from "../src/env";

const E = env as unknown as Env;

async function clean() {
  await env.DB.prepare("DELETE FROM oncall_shifts WHERE responder LIKE 'UROSTER%'").run();
  await env.DB.prepare("DELETE FROM oncall_responders WHERE id LIKE 'UROSTER%'").run();
  __setDirectoryFetch(null);
}

describe("on-call roster management", () => {
  afterEach(clean);

  it("adds a responder, resolving the name from Slack when omitted", async () => {
    __setDirectoryFetch(async () => ({ UROSTER001: "Ada Lovelace" }));
    const r = await addResponder(E, { id: "UROSTER001", phone: "+61400000000" });
    expect(r.name).toBe("Ada Lovelace");
    expect(r.phone).toBe("+61400000000");
    expect(r.active).toBe(1);
  });

  it("a name of only zero-width characters counts as no name (#513)", async () => {
    __setDirectoryFetch(async () => ({ UROSTER001: "Ada Lovelace" }));
    const r = await addResponder(E, { id: "UROSTER001", name: "\u200B\u200B" });
    expect(r.name).toBe("Ada Lovelace");
    const u = await updateResponder(E, "UROSTER001", { name: "\u2060 \u200C" });
    expect(u!.name).toBe("Ada Lovelace");
    const v = await updateResponder(E, "UROSTER001", { name: "\u200BAda\u200B" });
    expect(v!.name).toBe("Ada");
  });

  it("rejects a non-user id", async () => {
    await expect(addResponder(E, { id: "not-a-user" })).rejects.toThrow("invalid_user_id");
  });

  it("reorder sets sort_order = rotation order", async () => {
    __setDirectoryFetch(async () => ({ UROSTER001: "A", UROSTER002: "B", UROSTER003: "C" }));
    await addResponder(E, { id: "UROSTER001", name: "A" });
    await addResponder(E, { id: "UROSTER002", name: "B" });
    await addResponder(E, { id: "UROSTER003", name: "C" });
    await reorderResponders(E, ["UROSTER003", "UROSTER001", "UROSTER002"]);
    const ours = (await listResponders(E)).filter((r) => r.id.startsWith("UROS"));
    expect(ours.map((r) => r.id)).toEqual(["UROSTER003", "UROSTER001", "UROSTER002"]);
  });

  it("deactivate flips active; remove drops a responder while another stays active", async () => {
    await addResponder(E, { id: "UROSTER001", name: "A" });
    await addResponder(E, { id: "UROSTER002", name: "B" });
    await addResponder(E, { id: "UROSTER003", name: "C" });
    await updateResponder(E, "UROSTER002", { active: false });
    const b = (await listResponders(E)).find((r) => r.id === "UROSTER002")!;
    expect(b.active).toBe(0);
    // 001 + 003 still active → removing 001 is allowed
    const res = await removeResponder(E, "UROSTER001");
    expect(res.removed).toBe(true);
  });

  it("deactivating the responder holding the current shift hands it to the next active responder (#205)", async () => {
    await addResponder(E, { id: "UROSTER001", name: "A" });
    await addResponder(E, { id: "UROSTER002", name: "B" });
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES ('shift_UROSTER_cur', 'UROSTER001', ?, ?, 0)",
    ).bind(new Date(now - 3600_000).toISOString(), new Date(now + 3600_000).toISOString()).run();
    await updateResponder(E, "UROSTER001", { active: false });
    const row = await env.DB.prepare("SELECT responder FROM oncall_shifts WHERE id = 'shift_UROSTER_cur'")
      .first<{ responder: string }>();
    expect(row?.responder).not.toBe("UROSTER001");
    const holder = await env.DB.prepare("SELECT active FROM oncall_responders WHERE id = ?")
      .bind(row!.responder).first<{ active: number }>();
    expect(holder?.active).toBe(1);
    await env.DB.prepare("DELETE FROM oncall_shifts WHERE id = 'shift_UROSTER_cur'").run();
  });

  it("refuses to pause the last ACTIVE responder, like remove (#525)", async () => {
    await addResponder(E, { id: "UROSTER001", name: "Solo" });
    await expect(updateResponder(E, "UROSTER001", { active: false })).rejects.toThrow("min_one");
    const solo = (await listResponders(E)).find((r) => r.id === "UROSTER001")!;
    expect(solo.active).toBe(1);
    // Other edits to the only active responder still go through.
    const renamed = await updateResponder(E, "UROSTER001", { name: "Solo Two", active: true });
    expect(renamed!.name).toBe("Solo Two");
    // With a second active responder, pausing is allowed again.
    await addResponder(E, { id: "UROSTER002", name: "B" });
    const paused = await updateResponder(E, "UROSTER001", { active: false });
    expect(paused!.active).toBe(0);
  });

  it("refuses to remove the last ACTIVE responder (min one)", async () => {
    await addResponder(E, { id: "UROSTER001", name: "Solo" });
    const res = await removeResponder(E, "UROSTER001");
    expect(res).toEqual({ removed: false, reason: "min_one" });
    expect((await listResponders(E)).some((r) => r.id === "UROSTER001")).toBe(true);
  });

  it("syncs the roster from the Engineering usergroup, appending missing members", async () => {
    const { __setUsergroupClient } = await import("../src/teams/service");
    __setUsergroupClient({ listUsers: async () => ["UROSTER001", "UROSTER002"], setUsers: async () => {} });
    __setDirectoryFetch(async () => ({ UROSTER001: "Ada", UROSTER002: "Grace" }));
    // one already present → sync adds only the other
    await addResponder(E, { id: "UROSTER001", name: "Ada" });
    const { syncRosterFromEngineering } = await import("../src/oncall/roster");
    const res = await syncRosterFromEngineering({ ...E, TEAM_ENGINEERING_USERGROUP: "S_ENG" });
    expect(res.added).toEqual(["UROSTER002"]);
    const ids = res.responders.filter((r) => r.id.startsWith("UROSTER")).map((r) => r.id).sort();
    expect(ids).toEqual(["UROSTER001", "UROSTER002"]);
    __setUsergroupClient(null);
  });

  it("sync reports engineering_group_unconfigured when the group is unset", async () => {
    const { syncRosterFromEngineering } = await import("../src/oncall/roster");
    const res = await syncRosterFromEngineering({ ...E, TEAM_ENGINEERING_USERGROUP: undefined });
    expect(res.reason).toBe("engineering_group_unconfigured");
  });
});
