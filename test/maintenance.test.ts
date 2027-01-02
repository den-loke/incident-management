import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  scheduleMaintenance,
  listMaintenance,
  cancelMaintenance,
  reconcileMaintenance,
} from "../src/maintenance/service";

const COMP = "cmp_maint_test";

async function seedComponent() {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO components (id, name, status) VALUES (?, 'Maint Test', 'operational')",
  ).bind(COMP).run();
}
async function compStatus(): Promise<string> {
  const r = await env.DB.prepare("SELECT status FROM components WHERE id = ?").bind(COMP).first<{ status: string }>();
  return r?.status ?? "";
}
async function clean() {
  await env.DB.prepare("DELETE FROM maintenance_windows WHERE title LIKE 'MW_%'").run();
  await env.DB.prepare("DELETE FROM components WHERE id = ?").bind(COMP).run();
}

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

describe("scheduled maintenance", () => {
  beforeEach(async () => {
    await clean();
    await seedComponent();
  });
  afterEach(clean);

  it("schedules a window (status scheduled) and lists it", async () => {
    const w = await scheduleMaintenance(env as any, {
      title: "MW_future",
      components: [COMP],
      starts_at: iso(3600_000),
      ends_at: iso(7200_000),
    });
    expect(w.status).toBe("scheduled");
    const list = await listMaintenance(env as any);
    expect(list.some((x) => x.id === w.id)).toBe(true);
  });

  it("reconcile activates a window whose start has passed and flips components", async () => {
    const w = await scheduleMaintenance(env as any, {
      title: "MW_active",
      components: [COMP],
      starts_at: iso(-60_000), // started a minute ago
      ends_at: iso(3600_000), // ends in an hour
    });
    const r = await reconcileMaintenance(env as any);
    expect(r.activated).toBeGreaterThanOrEqual(1);
    expect(await compStatus()).toBe("under_maintenance");
    const list = await listMaintenance(env as any);
    expect(list.find((x) => x.id === w.id)?.status).toBe("active");
  });

  it("reconcile completes a window whose end has passed and restores components", async () => {
    await env.DB.prepare("UPDATE components SET status = 'under_maintenance' WHERE id = ?").bind(COMP).run();
    const w = await scheduleMaintenance(env as any, {
      title: "MW_done",
      components: [COMP],
      starts_at: iso(-7200_000),
      ends_at: iso(-60_000), // ended a minute ago
    });
    // it's still 'scheduled' in the row; reconcile should complete it directly.
    const r = await reconcileMaintenance(env as any);
    expect(r.completed).toBeGreaterThanOrEqual(1);
    expect(await compStatus()).toBe("operational");
    const list = await listMaintenance(env as any);
    // completed windows drop out of the active filter used by the section, but
    // listMaintenance returns them too (ordered after active).
    expect(list.find((x) => x.id === w.id)?.status).toBe("completed");
  });

  it("overlapping windows: the first to end leaves the component under maintenance", async () => {
    await scheduleMaintenance(env as any, { title: "MW_short", components: [COMP], starts_at: iso(-60_000), ends_at: iso(60_000) });
    const long = await scheduleMaintenance(env as any, { title: "MW_long", components: [COMP], starts_at: iso(-60_000), ends_at: iso(3600_000) });
    await reconcileMaintenance(env as any);
    expect(await compStatus()).toBe("under_maintenance");
    // The short window ends; the long one is still running.
    await reconcileMaintenance(env as any, new Date(Date.now() + 120_000));
    expect(await compStatus()).toBe("under_maintenance");
    // Cancelling the long one restores the component.
    expect(await cancelMaintenance(env as any, long.id)).toBe(true);
    expect(await compStatus()).toBe("operational");
  });

  it("cancel restores components on an active window", async () => {
    const w = await scheduleMaintenance(env as any, {
      title: "MW_cancel",
      components: [COMP],
      starts_at: iso(-60_000),
      ends_at: iso(3600_000),
    });
    await reconcileMaintenance(env as any); // → active, component under_maintenance
    expect(await compStatus()).toBe("under_maintenance");
    const ok = await cancelMaintenance(env as any, w.id);
    expect(ok).toBe(true);
    expect(await compStatus()).toBe("operational");
  });

  it("reconcile is idempotent (no double-activate)", async () => {
    await scheduleMaintenance(env as any, {
      title: "MW_idem",
      components: [COMP],
      starts_at: iso(-60_000),
      ends_at: iso(3600_000),
    });
    await reconcileMaintenance(env as any);
    const second = await reconcileMaintenance(env as any);
    expect(second.activated).toBe(0);
  });

  // #797: a cancel and the minute sweep landing on the same window.
  describe("cancel racing the sweep (#797)", () => {
    /** An env that runs `other` once, just before the first write whose SQL matches. */
    function interrupted(match: RegExp, other: () => Promise<unknown>, when: "before" | "after" = "before") {
      let fired = false;
      const wrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
        new Proxy(stmt, {
          get(target, prop) {
            if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...args));
            if (prop === "run") {
              return async () => {
                const go = !fired;
                fired = true;
                if (go && when === "before") await other();
                const res = await target.run();
                if (go && when === "after") await other();
                return res;
              };
            }
            const v = Reflect.get(target, prop);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      const DB = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") {
            return (sql: string) => (match.test(sql) ? wrap(target.prepare(sql)) : target.prepare(sql));
          }
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return { env: { ...env, DB } as any, fired: () => fired };
    }
    const WINDOW_WRITE = /^UPDATE maintenance_windows/;
    const COMPONENT_WRITE = /^UPDATE components/;
    const started = (title: string) =>
      scheduleMaintenance(env as any, { title, components: [COMP], starts_at: iso(-60_000), ends_at: iso(3600_000) });
    async function windowStatus(id: string): Promise<string | undefined> {
      const r = await env.DB.prepare("SELECT status FROM maintenance_windows WHERE id = ?").bind(id).first<{ status: string }>();
      return r?.status;
    }
    async function activations(id: string): Promise<number> {
      const r = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'maintenance.activate' AND target_id = ?",
      ).bind(id).first<{ n: number }>();
      return r?.n ?? 0;
    }

    it("a cancel just before the sweep's status write stays cancelled", async () => {
      const w = await started("MW_race_sweep_last");
      const race = interrupted(WINDOW_WRITE, async () => expect(await cancelMaintenance(env as any, w.id)).toBe(true));
      await reconcileMaintenance(race.env);
      expect(race.fired()).toBe(true);
      expect(await windowStatus(w.id)).toBe("cancelled");
      expect(await compStatus()).toBe("operational");
      expect(await activations(w.id)).toBe(0);
    });

    it("the sweep starting the window just before the cancel's status write is undone", async () => {
      const w = await started("MW_race_cancel_last");
      const race = interrupted(WINDOW_WRITE, () => reconcileMaintenance(env as any));
      expect(await cancelMaintenance(race.env, w.id)).toBe(true);
      expect(race.fired()).toBe(true);
      expect(await windowStatus(w.id)).toBe("cancelled");
      expect(await compStatus()).toBe("operational");
    });

    it.each(["before", "after"] as const)("a cancel %s a component is marked leaves it restored", async (when) => {
      const w = await started(`MW_race_mark_${when}`);
      const race = interrupted(COMPONENT_WRITE, () => cancelMaintenance(env as any, w.id), when);
      await reconcileMaintenance(race.env);
      expect(race.fired()).toBe(true);
      expect(await windowStatus(w.id)).toBe("cancelled");
      expect(await compStatus()).toBe("operational");
      expect(await activations(w.id)).toBe(0);
    });

    it("a window the sweep completes first can't also be cancelled", async () => {
      const w = await started("MW_race_complete");
      await reconcileMaintenance(env as any);
      const race = interrupted(WINDOW_WRITE, () => reconcileMaintenance(env as any, new Date(Date.now() + 7200_000)));
      expect(await cancelMaintenance(race.env, w.id)).toBe(false);
      expect(await windowStatus(w.id)).toBe("completed");
      expect(await compStatus()).toBe("operational");
    });

    it("a cancel just before the sweep completes the window stays cancelled", async () => {
      const w = await started("MW_race_complete_last");
      await reconcileMaintenance(env as any);
      const race = interrupted(WINDOW_WRITE, () => cancelMaintenance(env as any, w.id));
      await reconcileMaintenance(race.env, new Date(Date.now() + 7200_000));
      expect(await windowStatus(w.id)).toBe("cancelled");
      expect(await compStatus()).toBe("operational");
    });

    it("a failed component write gives the window back, so the next sweep starts it", async () => {
      const w = await started("MW_mark_fails");
      const broken = interrupted(COMPONENT_WRITE, async () => {
        throw new Error("D1 down");
      });
      await expect(reconcileMaintenance(broken.env)).rejects.toThrow("D1 down");
      expect(await windowStatus(w.id)).toBe("scheduled");
      await reconcileMaintenance(env as any);
      expect(await windowStatus(w.id)).toBe("active");
      expect(await compStatus()).toBe("under_maintenance");
    });
  });
});
