import {
  env,
  runInDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import {
  Incident,
  ALARM_INTERVAL_MS,
  __resetIncidentClientOverrides,
  __setIncidentClientOverrides,
} from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

// One shared fake per test so we can seed inbound messages and inspect
// outbound posts across declare -> alarm -> resolve.
let slack: FakeSlackClient;
let summarizer: FakeSummarizer;

function stubFor(name: string) {
  const id = env.INCIDENT.idFromName(name);
  return env.INCIDENT.get(id);
}

function command(body: unknown): Request {
  return new Request("https://do/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  slack = new FakeSlackClient();
  summarizer = new FakeSummarizer();
  __setIncidentClientOverrides({
    slack: () => slack,
    summarizer: () => summarizer,
    // sink is left to default: the real InternalStatusSink over the test D1.
  });
});

afterEach(() => {
  __resetIncidentClientOverrides();
  vi.restoreAllMocks();
});

describe("Incident DO lifecycle", () => {
  it.each([
    ["test", 15_000],
    ["production", ALARM_INTERVAL_MS],
    [undefined, ALARM_INTERVAL_MS],
  ] as const)("arms and reschedules the correct alarm interval in %s", async (deployment, interval) => {
    const incidentId = `inc_scale_${deployment ?? "missing"}`;
    const stub = stubFor(incidentId);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await runInDurableObject(stub, async (_instance, state) => {
      const incident = new Incident(state, {
        ...env, DEPLOYMENT_ENV: deployment, TIME_SCALE: "60",
      } as Env);
      const declared = await incident.fetch(command({ cmd: "declare", name: "Scaled alarm", id: incidentId }));
      const { channelId } = await declared.json() as { channelId: string };
      expect(await state.storage.getAlarm()).toBe(start + interval);
      slack.seedMessage(channelId, "U_ONCALL", "Investigating");
      clock.mockReturnValue(start + interval);
      await incident.alarm();
      expect(summarizer.calls).toHaveLength(1);
      expect(await state.storage.getAlarm()).toBe(start + 2 * interval);
      await incident.fetch(command({ cmd: "resolve" }));
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("declare -> alarm posts an update to D1 + Slack -> resolve stops the loop", async () => {
    const incidentId = "inc_test_1";
    const stub = stubFor(incidentId);

    // 1) Declare.
    const declareRes = await stub.fetch(
      command({
        cmd: "declare",
        name: "API latency spike",
        body: "Users seeing 500s",
        id: incidentId,
      }),
    );
    const declared = (await declareRes.json()) as {
      incidentId: string;
      channelId: string;
    };
    expect(declared.incidentId).toBe(incidentId);
    expect(slack.created).toHaveLength(1); // channel created
    const channelId = declared.channelId;

    // Incident persisted to D1 (source of truth) with the opening update.
    const incRow = await env.DB.prepare(
      "SELECT * FROM incidents WHERE id = ?",
    )
      .bind(incidentId)
      .first<{ id: string; status: string; resolved_at: string | null }>();
    expect(incRow?.status).toBe("investigating");
    expect(incRow?.resolved_at).toBeNull();

    // An alarm must be armed after declare.
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });

    // 2) New channel activity, then advance the alarm.
    slack.seedMessage(channelId, "U_ONCALL", "DB connection pool exhausted");

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    // The alarm summarized -> appended an update to D1 -> posted to Slack.
    const updatesAfterAlarm = await env.DB.prepare(
      "SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY created_at",
    )
      .bind(incidentId)
      .all<{ body: string; status: string }>();
    // opening update + the alarm-generated update
    expect(updatesAfterAlarm.results.length).toBeGreaterThanOrEqual(2);
    const alarmUpdate = updatesAfterAlarm.results.at(-1)!;
    // A summary keeps the current status; it doesn't claim mitigation.
    expect(alarmUpdate.status).toBe("investigating");
    expect(summarizer.calls.length).toBe(1); // OpenAI was consulted once

    // It was posted to the incident channel as a small, labelled
    // "Current summary" context block, not a full-size message.
    const summaryPost = slack.postedBlocks.find((p) => p.channel === channelId && p.text.includes(alarmUpdate.body));
    expect(summaryPost?.text).toBe(`:memo: Current summary: ${alarmUpdate.body}`);
    const block = summaryPost!.blocks[0] as { type: string; elements: { text: string }[] };
    expect(block.type).toBe("context");
    expect(block.elements[0].text).toContain("*Current summary*");
    expect(block.elements[0].text).toContain(alarmUpdate.body);
    // The pinned card carries it too.
    const card = await env.DB.prepare("SELECT current_summary FROM incidents WHERE id = ?")
      .bind(incidentId)
      .first<{ current_summary: string }>();
    expect(card?.current_summary).toBe(alarmUpdate.body);

    // The loop rescheduled (still open).
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });

    // 3) Resolve.
    await stub.fetch(command({ cmd: "resolve", body: "Pool size increased" }));

    const resolvedRow = await env.DB.prepare(
      "SELECT status, resolved_at FROM incidents WHERE id = ?",
    )
      .bind(incidentId)
      .first<{ status: string; resolved_at: string | null }>();
    expect(resolvedRow?.status).toBe("resolved");
    expect(resolvedRow?.resolved_at).not.toBeNull();

    // The alarm was cancelled on resolve.
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });

    // 4) Even if an alarm somehow fires post-resolve, it must NOT reschedule.
    await runInDurableObject(stub, async (instance, state) => {
      await instance.alarm?.();
      expect(await state.storage.getAlarm()).toBeNull();
    });

    // No new update was generated by the post-resolve alarm tick.
    const finalUpdates = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ?",
    )
      .bind(incidentId)
      .first<{ n: number }>();
    expect(finalUpdates?.n).toBe(updatesAfterAlarm.results.length + 1); // +1 = the resolve update only
  });

  it("alarm survives a model error, keeps the status, and stops once D1 says resolved", async () => {
    const incidentId = "inc_test_alarm_err";
    const stub = stubFor(incidentId);
    const { channelId } = (await (
      await stub.fetch(command({ cmd: "declare", name: "Model error", id: incidentId }))
    ).json()) as { channelId: string };
    await env.DB.prepare("UPDATE incidents SET status = 'identified' WHERE id = ?").bind(incidentId).run();
    slack.seedMessage(channelId, "U_ONCALL", "Found it");

    const count = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ?").bind(incidentId).first<{ n: number }>())!.n;
    const base = await count();

    // The model rejects the call: no update, but the loop stays armed.
    vi.spyOn(summarizer, "summarize").mockRejectedValueOnce(new Error("openai failed: bad param"));
    await runInDurableObject(stub, async (instance, state) => {
      await instance.alarm?.();
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(await count()).toBe(base);

    // Next tick works and keeps 'identified' (not forced to monitoring).
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm?.();
    });
    const row = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(incidentId).first<{ status: string }>();
    expect(row?.status).toBe("identified");
    expect(await count()).toBe(base + 1);

    // Resolved outside the DO (e.g. the joint-resolve service): the loop stops.
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    slack.seedMessage(channelId, "U_ONCALL", "late chatter");
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
      await instance.alarm?.();
    });
    expect(await count()).toBe(base + 1);
  });

  it("alarm survives a Slack history error and keeps the loop armed (#346)", async () => {
    const incidentId = "inc_test_alarm_slack_err";
    const stub = stubFor(incidentId);
    const { channelId } = (await (
      await stub.fetch(command({ cmd: "declare", name: "Slack 429", id: incidentId }))
    ).json()) as { channelId: string };
    slack.seedMessage(channelId, "U_ONCALL", "Still digging");
    const count = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ?").bind(incidentId).first<{ n: number }>())!.n;
    const base = await count();

    vi.spyOn(slack, "history").mockRejectedValueOnce(new Error("slack conversations.history failed: ratelimited"));
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      await instance.alarm?.();
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(await count()).toBe(base);

    // The next tick summarizes as usual.
    await runInDurableObject(stub, async (instance) => {
      await instance.alarm?.();
    });
    expect(await count()).toBe(base + 1);
  });

  it("alarm stops for good once the incident row is gone, e.g. a purged drill (#346)", async () => {
    const incidentId = "inc_test_alarm_purged";
    const stub = stubFor(incidentId);
    const { channelId } = (await (
      await stub.fetch(command({ cmd: "declare", name: "[E2E] purged", id: incidentId }))
    ).json()) as { channelId: string };
    slack.seedMessage(channelId, "U_ONCALL", "chatter");
    await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id = ?").bind(incidentId).run();
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(incidentId).run();

    const history = vi.spyOn(slack, "history");
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      await instance.alarm?.();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(history).not.toHaveBeenCalled();
  });

  it("a message addressed to the bot doesn't set off an auto-summary under the bot's answer", async () => {
    const incidentId = "inc_test_alarm_mention";
    const stub = stubFor(incidentId);
    const { channelId } = (await (
      await stub.fetch(command({ cmd: "declare", name: "Missing points", id: incidentId }))
    ).json()) as { channelId: string };
    const tick = () => runInDurableObject(stub, async (instance) => instance.alarm?.());

    // A first summary teaches the DO its own bot user id.
    slack.seedMessage(channelId, "U_SUP", "One merchant reports missing points");
    await tick();
    expect(summarizer.calls.length).toBe(1);

    // Only a question to the bot since: the bot answers it, so no summary.
    slack.seedMessage(channelId, "U_MGR", "<@incident-bot> what's going on here?");
    await tick();
    expect(summarizer.calls.length).toBe(1);

    // Real responder chat still gets summarized.
    slack.seedMessage(channelId, "U_ENG", "14 tickets from 6 merchants across AU and NZ");
    await tick();
    expect(summarizer.calls.length).toBe(2);
  });

  it("a summary that finishes after a resolve doesn't reopen the incident (#193)", async () => {
    for (const via of ["alarm", "summarize"] as const) {
      const incidentId = `inc_test_late_summary_${via}`;
      const stub = stubFor(incidentId);
      const { channelId } = (await (
        await stub.fetch(command({ cmd: "declare", name: "Late summary", id: incidentId }))
      ).json()) as { channelId: string };
      slack.seedMessage(channelId, "U_SUPPORT", "venue confirmed fixed");
      const count = async () =>
        (await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ?").bind(incidentId).first<{ n: number }>())!.n;

      // The incident resolves while the model call is in flight.
      vi.spyOn(summarizer, "summarize").mockImplementationOnce(async () => {
        // Resolved elsewhere (joint resolve writes D1) mid-call.
        await env.DB.prepare(
          "UPDATE incidents SET status = 'resolved', resolved_at = '2026-12-03T00:00:00.000Z' WHERE id = ?",
        ).bind(incidentId).run();
        return "Summary written before the resolve landed.";
      });
      const before = await count();
      if (via === "alarm") {
        await runInDurableObject(stub, async (instance) => {
          await instance.alarm?.();
        });
      } else {
        await stub.fetch(command({ cmd: "summarize" }));
      }

      const row = await env.DB.prepare("SELECT status, resolved_at FROM incidents WHERE id = ?")
        .bind(incidentId)
        .first<{ status: string; resolved_at: string | null }>();
      expect(row?.status).toBe("resolved");
      expect(row?.resolved_at).not.toBeNull();
      // The stale summary was dropped, and the alarm loop isn't re-armed.
      expect(await count()).toBe(before);
      if (via === "alarm") {
        await runInDurableObject(stub, async (_i, state) => {
          await state.storage.deleteAlarm();
          await (_i as { alarm?: () => Promise<void> }).alarm?.();
          expect(await state.storage.getAlarm()).toBeNull();
        });
      }
    }
  });

  it("alarm summarizes only new human activity, never its own posts", async () => {
    const incidentId = "inc_test_no_echo";
    const stub = stubFor(incidentId);
    const { channelId } = (await (
      await stub.fetch(command({ cmd: "declare", name: "No echo", id: incidentId }))
    ).json()) as { channelId: string };
    const tick = () => runInDurableObject(stub, async (instance) => { await instance.alarm?.(); });

    slack.seedMessage(channelId, "U_ONCALL", "Rolling back");
    await tick();
    expect(summarizer.calls).toHaveLength(1);

    // Our own summary is now the newest message: no new summary (tick 2 learns our bot user).
    await tick();
    await tick();
    expect(summarizer.calls).toHaveLength(1);

    // Another post by our bot (e.g. a reminder) is not activity either.
    await slack.postMessage(channelId, "reminder: post an update");
    await tick();
    expect(summarizer.calls).toHaveLength(1);

    // A person speaking is.
    slack.seedMessage(channelId, "U_ONCALL", "Rollback done");
    await tick();
    expect(summarizer.calls).toHaveLength(2);
  });

  it("an update or status change posted through the bot sets off one new summary (#608)", async () => {
    const incidentId = "inc_test_update_is_news";
    const stub = stubFor(incidentId);
    const { channelId } = (await (
      await stub.fetch(command({ cmd: "declare", name: "Receipts late", id: incidentId }))
    ).json()) as { channelId: string };
    // created_at has millisecond precision: keep each step in its own millisecond.
    let now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    const step = () => { now += 1000; vi.setSystemTime(now); };
    const tick = async () => { step(); await runInDurableObject(stub, async (instance) => { await instance.alarm?.(); }); step(); };
    try {
      // Nothing has happened yet.
      await tick();
      expect(summarizer.calls).toHaveLength(0);

      slack.seedMessage(channelId, "U_ENG", "Receipts are printing 10 minutes late");
      await tick();
      expect(summarizer.calls).toHaveLength(1);

      // An update, then a status change, with nobody typing in the channel.
      await stub.fetch(command({ cmd: "postUpdate", body: "Rolled back, all receipts printed" }));
      await tick();
      expect(summarizer.calls).toHaveLength(2);
      await stub.fetch(command({ cmd: "postUpdate", body: "Queue is empty", status: "monitoring" }));
      await tick();
      expect(summarizer.calls).toHaveLength(3);

      // Neither the summaries themselves nor an event line set off another.
      await env.DB.prepare(
        "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES ('iu_608_event', ?, 'Severity set to SEV3', 'monitoring', ?, 'event')",
      ).bind(incidentId, new Date(now).toISOString()).run();
      await tick();
      await tick();
      expect(summarizer.calls).toHaveLength(3);

      // Nor does an on-demand summary, which is stored as an ordinary update.
      // It covers everything so far, so the card carries it.
      vi.spyOn(summarizer, "summarize").mockResolvedValueOnce("All receipts printed, watching the queue.");
      await stub.fetch(command({ cmd: "summarize" }));
      const card = await env.DB.prepare("SELECT current_summary FROM incidents WHERE id = ?")
        .bind(incidentId)
        .first<{ current_summary: string }>();
      expect(card?.current_summary).toBe("All receipts printed, watching the queue.");
      await tick();
      expect(summarizer.calls).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("declare is idempotent (a DO declares once)", async () => {
    const incidentId = "inc_test_2";
    const stub = stubFor(incidentId);

    const first = (await (
      await stub.fetch(command({ cmd: "declare", name: "X", id: incidentId }))
    ).json()) as { channelId: string };
    const second = (await (
      await stub.fetch(command({ cmd: "declare", name: "X again", id: incidentId }))
    ).json()) as { channelId: string };

    expect(second.channelId).toBe(first.channelId);
    expect(slack.created).toHaveLength(1); // channel created only once
  });
});
