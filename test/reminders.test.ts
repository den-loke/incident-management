import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sweepStakeholderReminders, thresholdLabel, elapsedLabel, resolveNudgeTarget, __setReminderSlackClient } from "../src/incidents/reminders";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import type { Env } from "../src/env";

function iso(minsAgo: number, from = Date.now()): string {
  return new Date(from - minsAgo * 60_000).toISOString();
}

async function seed(opts: {
  id: string;
  severity: string;
  status?: string;
  lastUpdatedMinsAgo: number;
  lastRemindedMinsAgo?: number | null;
  channel?: string | null;
  csl?: string | null;
  el?: string | null;
}) {
  const status = opts.status ?? "investigating";
  await env.DB.prepare(
    `INSERT INTO incidents (id, name, status, severity, routing_path, created_at, last_updated_at, last_reminded_at)
     VALUES (?, ?, ?, ?, 'internal', ?, ?, ?)`,
  ).bind(
    opts.id, opts.id, status, opts.severity,
    iso(opts.lastUpdatedMinsAgo + 5), iso(opts.lastUpdatedMinsAgo),
    opts.lastRemindedMinsAgo == null ? null : iso(opts.lastRemindedMinsAgo),
  ).run();
  // The clock runs from the last update from a person (#616), so the seed has one.
  await env.DB.prepare("INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, 'x', ?, ?)")
    .bind(`iu_seed_${opts.id}`, opts.id, status, iso(opts.lastUpdatedMinsAgo)).run();
  if (opts.channel !== null) {
    await env.DB.prepare(
      "INSERT INTO incident_channels (channel, incident_id, do_id) VALUES (?, ?, ?)",
    ).bind(opts.channel ?? `C_${opts.id}`, opts.id, opts.id).run();
  }
  if (opts.csl) {
    await env.DB.prepare(
      "INSERT INTO incident_roles (incident_id, role, slack_user_id, assigned_at) VALUES (?, 'customer_support_lead', ?, ?)",
    ).bind(opts.id, opts.csl, iso(0)).run();
  }
  if (opts.el) {
    await env.DB.prepare(
      "INSERT INTO incident_roles (incident_id, role, slack_user_id, assigned_at) VALUES (?, 'engineering_lead', ?, ?)",
    ).bind(opts.id, opts.el, iso(0)).run();
  }
}

describe("stakeholder-waiting reminders", () => {
  let fake: FakeSlackClient;
  const wipe = async () => {
    // Delete every table that FK-references incidents BEFORE incidents itself —
    // shared D1 (isolatedStorage off) means other files' rows can dangle.
    for (const t of [
      "oncall_escalations",
      "oncall_alerts",
      "incident_resolution_requests",
      "postmortem_action_items",
      "postmortems",
      "incident_roles",
      "incident_channels",
      "incident_updates",
      "incidents",
    ]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  };
  beforeEach(async () => {
    fake = new FakeSlackClient(false);
    __setReminderSlackClient(() => fake);
    await wipe();
  });
  afterEach(async () => {
    __setReminderSlackClient(undefined);
    await wipe();
  });

  it.each([
    ["test", "sev1", 15_000],
    ["test", "sev2", 15_000],
    ["test", "sev3", 60_000],
    ["production", "sev1", 900_000],
    ["production", "sev3", 3_600_000],
    [undefined, "sev1", 900_000],
  ] as const)("uses exact stale and repeat-reminder boundaries in %s for %s", async (deployment, severity, threshold) => {
    const timerEnv = { ...env, DEPLOYMENT_ENV: deployment, TIME_SCALE: "60" } as Env;
    await seed({ id: "INC-SCALE", severity, lastUpdatedMinsAgo: 0 });
    const start = new Date().toISOString();
    const startMs = new Date(start).getTime();
    await env.DB.prepare("UPDATE incidents SET created_at = ?, last_updated_at = ? WHERE id = 'INC-SCALE'")
      .bind(start, start).run();
    await env.DB.prepare("UPDATE incident_updates SET created_at = ? WHERE id = 'iu_seed_INC-SCALE'").bind(start).run();

    expect((await sweepStakeholderReminders(timerEnv, new Date(startMs + threshold - 1))).reminded).toBe(0);
    expect((await sweepStakeholderReminders(timerEnv, new Date(startMs + threshold))).reminded).toBe(1);
    // Second nudge backs off to 2x threshold after the first (#267).
    expect((await sweepStakeholderReminders(timerEnv, new Date(startMs + 3 * threshold - 1))).reminded).toBe(0);
    expect((await sweepStakeholderReminders(timerEnv, new Date(startMs + 3 * threshold))).reminded).toBe(1);
    const row = await env.DB.prepare("SELECT last_reminded_at FROM incidents WHERE id = 'INC-SCALE'")
      .first<{ last_reminded_at: string }>();
    expect(row?.last_reminded_at).toBe(new Date(startMs + 3 * threshold).toISOString());
  });

  it("nudges a SEV1 quiet for >15 min, tagging the Customer Support Lead", async () => {
    await seed({ id: "INC-1", severity: "sev1", lastUpdatedMinsAgo: 20, csl: "U_CSL", el: "U_EL" });
    const r = await sweepStakeholderReminders(env as any);
    expect(r.reminded).toBe(1);
    expect(fake.posted).toHaveLength(1);
    expect(fake.posted[0].channel).toBe("C_INC-1");
    expect(fake.posted[0].text).toContain("<@U_CSL>"); // CSL preferred over EL
  });

  it("does NOT nudge a SEV3 quiet for only 20 min (60-min threshold)", async () => {
    await seed({ id: "INC-2", severity: "sev3", lastUpdatedMinsAgo: 20, csl: "U_CSL" });
    const r = await sweepStakeholderReminders(env as any);
    expect(r.reminded).toBe(0);
    expect(fake.posted).toHaveLength(0);
  });

  it("nudges a SEV3 quiet for >60 min", async () => {
    await seed({ id: "INC-3", severity: "sev3", lastUpdatedMinsAgo: 75, csl: "U_CSL" });
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(1);
  });

  it("suppresses a re-nudge within a threshold window of the last reminder", async () => {
    // SEV1 (15m): quiet 40m but reminded 5m ago → still within window → skip.
    await seed({ id: "INC-4", severity: "sev1", lastUpdatedMinsAgo: 40, lastRemindedMinsAgo: 5, csl: "U_CSL" });
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(0);
  });

  it("re-nudges once the reminder window has elapsed", async () => {
    // SEV1 (15m): quiet 40m, last reminded 20m ago → window elapsed → nudge again.
    await seed({ id: "INC-5", severity: "sev1", lastUpdatedMinsAgo: 40, lastRemindedMinsAgo: 20, csl: "U_CSL" });
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(1);
  });

  it("backs off, stops after MAX_REMINDERS, and re-arms on an update (#267)", async () => {
    const T = 15 * 60_000;
    await seed({ id: "INC-BO", severity: "sev1", lastUpdatedMinsAgo: 0, csl: "U_CSL" });
    const t0 = Date.now();
    await env.DB.prepare("UPDATE incidents SET created_at = ?, last_updated_at = ? WHERE id = 'INC-BO'")
      .bind(new Date(t0).toISOString(), new Date(t0).toISOString()).run();
    await env.DB.prepare("UPDATE incident_updates SET created_at = ? WHERE id = 'iu_seed_INC-BO'").bind(new Date(t0).toISOString()).run();
    // Nudges land at 1x, then +1x, +2x, +4x, +8x threshold gaps.
    let at = T;
    for (let n = 0; n < 5; n++) {
      expect((await sweepStakeholderReminders(env as any, new Date(t0 + at - 1))).reminded).toBe(0);
      expect((await sweepStakeholderReminders(env as any, new Date(t0 + at))).reminded).toBe(1);
      at += T * 2 ** (n + 1);
    }
    expect(fake.posted).toHaveLength(5);
    expect(fake.posted[0].text).not.toContain("reminder ");
    expect(fake.posted[4].text).toContain("reminder 5 of 5");
    // Capped: nothing more however long it stays quiet.
    expect((await sweepStakeholderReminders(env as any, new Date(t0 + 1000 * T))).reminded).toBe(0);
    // An update after the last nudge re-arms the count.
    const upd = new Date(t0 + 1000 * T + 1).toISOString();
    await env.DB.prepare("INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES ('iu_bo_2', 'INC-BO', 'still on it', 'investigating', ?)").bind(upd).run();
    expect((await sweepStakeholderReminders(env as any, new Date(t0 + 1001 * T + 1))).reminded).toBe(1);
    expect(fake.posted[5].text).not.toContain("reminder ");
  });

  it("an automatic summary doesn't stop the clock; a person's update does; the text says how to post (#616)", async () => {
    await seed({ id: "INC-SUM", severity: "sev1", lastUpdatedMinsAgo: 20, csl: "U_CSL" });
    // A summary 2 minutes ago, and the incident's last_updated_at moved with it (as the sink does).
    await env.DB.prepare("INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES ('iu_sum', 'INC-SUM', 'Progress: still looking.', 'investigating', ?, 'summary')").bind(iso(2)).run();
    await env.DB.prepare("UPDATE incidents SET last_updated_at = ? WHERE id = 'INC-SUM'").bind(iso(2)).run();
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(1);
    const text = fake.posted[0].text;
    expect(text).toContain("no update on this incident for ~20 min");
    expect(text).toContain("press *Post update* on the pinned card, use `/incident update <text>`");
    expect(text).not.toContain("resets the clock");

    // A person's update 1 minute ago: fresh again.
    await env.DB.prepare("INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES ('iu_hum', 'INC-SUM', '<@U1>: no change', 'investigating', ?)").bind(iso(1)).run();
    await env.DB.prepare("UPDATE incidents SET last_reminded_at = NULL WHERE id = 'INC-SUM'").run();
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(0);
  });

  it("falls back to the Engineering Lead, then @channel, when no CSL", async () => {
    await seed({ id: "INC-6", severity: "sev1", lastUpdatedMinsAgo: 20, el: "U_EL" });
    await sweepStakeholderReminders(env as any);
    expect(fake.posted[0].text).toContain("<@U_EL>");

    fake.posted.length = 0;
    await env.DB.prepare("DELETE FROM incident_roles WHERE incident_id = 'INC-6'").run();
    await env.DB.prepare("UPDATE incidents SET last_reminded_at = NULL WHERE id = 'INC-6'").run();
    await sweepStakeholderReminders(env as any);
    expect(fake.posted[0].text).toContain("<!channel>");
  });

  it("skips resolved incidents and incidents with no Slack channel", async () => {
    await seed({ id: "INC-7", severity: "sev1", status: "resolved", lastUpdatedMinsAgo: 60, csl: "U_CSL" });
    await seed({ id: "INC-8", severity: "sev1", lastUpdatedMinsAgo: 60, channel: null, csl: "U_CSL" });
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(0);
  });

  it("stamps last_reminded_at so the next immediate sweep is a no-op", async () => {
    await seed({ id: "INC-9", severity: "sev1", lastUpdatedMinsAgo: 20, csl: "U_CSL" });
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(1);
    // Immediately again: last_reminded_at just set → within window → no-op.
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(0);
  });

  it("nudges someone other than the requester when a resolve request is pending (#146)", async () => {
    await seed({ id: "INC-10", severity: "sev1", lastUpdatedMinsAgo: 1, csl: "U_CSL", el: "U0ENGINEER" });
    await env.DB.prepare(
      "INSERT INTO incident_resolution_requests (incident_id, requested_by, requested_at) VALUES ('INC-10', 'U0ENGINEER', ?)",
    ).bind(iso(20)).run();
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(1);
    const text = fake.posted[0].text;
    expect(text).toContain("<@U_CSL>");
    expect(text).toContain("resolve requested by <@U0ENGINEER>");
    expect(text).toContain("waiting for a second person");
    expect(text).toContain("Confirm resolve or Cancel");
    expect(text).not.toMatch(/✅|❌/);
    expect(text).not.toContain("Post an update for stakeholders");
    const audit = await env.DB.prepare(
      "SELECT action FROM audit_log WHERE target_id = 'INC-10' ORDER BY rowid DESC LIMIT 1",
    ).first<{ action: string }>();
    expect(audit?.action).toBe("incident.resolve_pending_reminder");
  });

  it("waits a full threshold after the resolve request before nudging", async () => {
    // Quiet for 40 min, but the request is only 5 min old: no stakeholder nag either.
    await seed({ id: "INC-11", severity: "sev1", lastUpdatedMinsAgo: 40, csl: "U_CSL", el: "U_ENG" });
    await env.DB.prepare(
      "INSERT INTO incident_resolution_requests (incident_id, requested_by, requested_at) VALUES ('INC-11', 'U_ENG', ?)",
    ).bind(iso(5)).run();
    expect((await sweepStakeholderReminders(env as any)).reminded).toBe(0);
  });

  it("ignores a confirmed resolve request", async () => {
    await seed({ id: "INC-12", severity: "sev1", lastUpdatedMinsAgo: 20, csl: "U_CSL", el: "U_ENG" });
    await env.DB.prepare(
      "INSERT INTO incident_resolution_requests (incident_id, requested_by, requested_at, confirmed_by, confirmed_at) VALUES ('INC-12', 'U_ENG', ?, 'U_CSL', ?)",
    ).bind(iso(20), iso(1)).run();
    await sweepStakeholderReminders(env as any);
    expect(fake.posted[0].text).toContain("Post an update for stakeholders");
  });
});

describe("resolveNudgeTarget", () => {
  it("prefers the CSL, skips the requester (across surfaces), then falls back to @channel", () => {
    expect(resolveNudgeTarget("U_ENG", "U_CSL", "U_ENG")).toBe("<@U_CSL>");
    expect(resolveNudgeTarget("web:U_CSL", "U_CSL", "U_ENG")).toBe("<@U_ENG>");
    expect(resolveNudgeTarget("U_X", null, "U_X")).toBe("<!channel>");
    expect(resolveNudgeTarget("U_X", null, null)).toBe("<!channel>");
  });
});

describe("elapsedLabel", () => {
  it("reports real minutes when timers are not compressed", () => {
    expect(elapsedLabel({ DEPLOYMENT_ENV: "production" } as Env, 20 * 60_000)).toBe("~20 min");
  });
  it("reports nominal time on compressed test timers", () => {
    const t = { DEPLOYMENT_ENV: "test", TIME_SCALE: "60" } as Env;
    expect(elapsedLabel(t, 15_000)).toBe("~15 min");
    expect(elapsedLabel(t, 4 * 60_000)).toBe("~4 h");
  });
});

describe("thresholdLabel", () => {
  it("states the nominal threshold when timers are not compressed", () => {
    expect(thresholdLabel("sev2", 900_000)).toBe("SEV2 threshold 15 min");
  });
  it("says the window is compressed on test instead of claiming 15 min", () => {
    expect(thresholdLabel("sev2", 15_000)).toBe("SEV2 threshold 15 min, compressed to 15 s on test");
    expect(thresholdLabel("sev3", 600_000)).toBe("SEV3 threshold 60 min, compressed to 10 min on test");
  });
});
