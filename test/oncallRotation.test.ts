import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  generateShifts,
  setOverride,
  whoIsOnCall,
  nextResponder,
} from "../src/oncall/rotation";

// Unique per-file ids so this shares the pool-wide D1 without colliding.
const R = {
  a: "U_rot_alice",
  b: "U_rot_bob",
  c: "U_rot_carol",
};
const ALL = Object.values(R);

async function seedResponders() {
  let i = 0;
  for (const id of ALL) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO oncall_responders (id, name, phone, active, sort_order) VALUES (?, ?, NULL, 1, ?)",
    )
      .bind(id, id, i++)
      .run();
  }
}

async function clean() {
  // Scope every delete to this file's responders / their shifts.
  const placeholders = ALL.map(() => "?").join(",");
  await env.DB.prepare(
    `DELETE FROM oncall_shifts WHERE responder IN (${placeholders})`,
  )
    .bind(...ALL)
    .run();
  await env.DB.prepare(
    `DELETE FROM oncall_responders WHERE id IN (${placeholders})`,
  )
    .bind(...ALL)
    .run();
}

describe("on-call rotation", () => {
  beforeEach(async () => {
    await clean();
    await seedResponders();
  });
  afterEach(clean);

  it("generateShifts materialises windows ahead and is idempotent", async () => {
    const first = await generateShifts(env as any, 4);
    expect(first.inserted).toBe(4);

    // Re-run: no new base windows inserted.
    const second = await generateShifts(env as any, 4);
    expect(second.inserted).toBe(0);

    const rows = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM oncall_shifts WHERE is_override = 0 AND responder IN (?,?,?)`,
    )
      .bind(...ALL)
      .first<{ n: number }>();
    expect(rows?.n).toBe(4);
  });

  async function runDaily(from: string, days: number) {
    const t0 = Date.parse(from);
    for (let d = 0; d < days; d++) await generateShifts(env as any, 4, new Date(t0 + d * 86400000));
    const q = await env.DB.prepare(
      `SELECT starts_at, ends_at FROM oncall_shifts WHERE is_override = 0 AND responder IN (?,?,?) ORDER BY starts_at`,
    )
      .bind(...ALL)
      .all<{ starts_at: string; ends_at: string }>();
    return q.results;
  }
  const melbHour = (iso: string) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: "Australia/Melbourne", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));

  it.each([
    ["clocks go back (4 Apr 2027)", "2027-03-10T03:00:00Z"],
    ["clocks go forward (3 Oct 2027)", "2027-09-08T03:00:00Z"],
  ])("one shift per week, always Monday 10:00 local, %s (#658)", async (_n, from) => {
    const rows = await runDaily(from, 40);
    for (const r of rows) {
      expect(melbHour(r.starts_at)).toBe("Mon 10:00");
      expect(melbHour(r.ends_at)).toBe("Mon 10:00");
    }
    for (let i = 1; i < rows.length; i++) expect(rows[i].starts_at).toBe(rows[i - 1].ends_at);
    expect(new Set(rows.map((r) => r.starts_at)).size).toBe(rows.length);
  });

  it("does not add a second set next to shifts stored an hour off (#658)", async () => {
    // Pre-fix rows: fixed 7x24h from Mon 29 Mar 10:00 AEDT = 28 Mar 23:00Z.
    await env.DB.prepare(
      "INSERT INTO oncall_shifts (id, responder, starts_at, ends_at, is_override) VALUES ('shift_658_a', ?, '2027-04-04T23:00:00.000Z', '2027-04-11T23:00:00.000Z', 0)",
    )
      .bind(R.a)
      .run();
    const r = await generateShifts(env as any, 1, new Date("2027-04-06T00:00:00Z"));
    expect(r.inserted).toBe(0);
  });

  async function baseHolders() {
    const q = await env.DB.prepare(
      `SELECT responder FROM oncall_shifts WHERE is_override = 0 AND responder IN (?,?,?) ORDER BY starts_at`,
    )
      .bind(...ALL)
      .all<{ responder: string }>();
    return q.results.map((r) => r.responder);
  }

  it("after a roster change the next week goes to the next active person (#746)", async () => {
    const t0 = new Date("2030-03-05T00:00:00Z");
    await generateShifts(env as any, 1, t0);
    const first = (await baseHolders())[0];
    // Pause someone who is not on call, drop the future shifts as roster.ts does, regenerate.
    const paused = ALL.find((id) => id !== first && id !== ALL[ALL.indexOf(first) + 1 > 2 ? 0 : ALL.indexOf(first) + 1])!;
    await env.DB.prepare("UPDATE oncall_responders SET active = 0 WHERE id = ?").bind(paused).run();
    await env.DB.prepare("DELETE FROM oncall_shifts WHERE is_override = 0 AND responder IN (?,?,?) AND starts_at > ?")
      .bind(...ALL, t0.toISOString())
      .run();
    await generateShifts(env as any, 6, t0);
    const holders = await baseHolders();
    expect(holders.length).toBe(6);
    expect(holders).not.toContain(paused);
    for (let i = 1; i < holders.length; i++) expect(holders[i]).not.toBe(holders[i - 1]);
    // Re-running adds nothing.
    expect((await generateShifts(env as any, 6, t0)).inserted).toBe(0);
  });

  it("continues from a holder who is no longer active (#746)", async () => {
    const t0 = new Date("2030-06-05T00:00:00Z");
    await generateShifts(env as any, 1, t0);
    const holder = (await baseHolders())[0];
    await env.DB.prepare("UPDATE oncall_responders SET active = 0 WHERE id = ?").bind(holder).run();
    await generateShifts(env as any, 3, t0);
    const holders = await baseHolders();
    expect(holders.slice(1)).not.toContain(holder);
    expect(holders[1]).not.toBe(holders[2]);
  });

  it("whoIsOnCall returns the responder covering an instant", async () => {
    await generateShifts(env as any, 4);
    const oc = await whoIsOnCall(env as any, new Date());
    expect(oc).not.toBeNull();
    expect(ALL).toContain(oc!.id);
  });

  it("an override wins over the base shift for the covered instant", async () => {
    await generateShifts(env as any, 4);
    const at = new Date();
    const base = await whoIsOnCall(env as any, at);
    // Pick a responder different from the base holder.
    const other = ALL.find((id) => id !== base!.id)!;
    const from = new Date(at.getTime() - 3600_000).toISOString();
    const to = new Date(at.getTime() + 3600_000).toISOString();
    await setOverride(env as any, other, from, to);

    const now = await whoIsOnCall(env as any, at);
    expect(now!.id).toBe(other);
  });

  it("the latest override wins when two start at the same time, in either order (#796)", async () => {
    const at = new Date();
    const from = new Date(at.getTime() - 3600_000).toISOString();
    for (const [first, second, hours] of [
      [R.a, R.b, [2, 2]],
      [R.a, R.b, [2, 3]],
      [R.a, R.b, [3, 2]],
      [R.b, R.a, [2, 2]],
    ] as const) {
      await env.DB.prepare("DELETE FROM oncall_shifts WHERE is_override = 1 AND responder IN (?, ?)")
        .bind(R.a, R.b)
        .run();
      await setOverride(env as any, first, from, new Date(at.getTime() + hours[0] * 3600_000).toISOString());
      await setOverride(env as any, second, from, new Date(at.getTime() + hours[1] * 3600_000).toISOString());
      expect((await whoIsOnCall(env as any, at))!.id).toBe(second);
    }
  });

  it("whoIsOnCall skips shifts and overrides held by an inactive responder (#205)", async () => {
    const at = new Date();
    const from = new Date(at.getTime() - 3600_000).toISOString();
    const to = new Date(at.getTime() + 3600_000).toISOString();
    await setOverride(env as any, R.a, from, to);
    expect((await whoIsOnCall(env as any, at))!.id).toBe(R.a);
    await env.DB.prepare("UPDATE oncall_responders SET active = 0 WHERE id = ?").bind(R.a).run();
    const now = await whoIsOnCall(env as any, at);
    expect(now?.id).not.toBe(R.a);
    if (now) expect(now.active).toBe(1);
  });

  it("whoIsOnCall returns null on an empty rotation (no deadlock)", async () => {
    await clean(); // no responders, no shifts
    const oc = await whoIsOnCall(env as any, new Date());
    expect(oc).toBeNull();
    // generateShifts also no-ops rather than erroring.
    const g = await generateShifts(env as any, 4);
    expect(g.inserted).toBe(0);
    await seedResponders(); // restore for afterEach symmetry
  });

  it("nextResponder round-robins over active responders", async () => {
    // Ordered by sort_order: alice(0), bob(1), carol(2).
    expect((await nextResponder(env as any, R.a))!.id).toBe(R.b);
    expect((await nextResponder(env as any, R.b))!.id).toBe(R.c);
    expect((await nextResponder(env as any, R.c))!.id).toBe(R.a); // wraps
  });
});
