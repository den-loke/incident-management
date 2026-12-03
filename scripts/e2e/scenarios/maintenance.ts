// Scheduled maintenance: the Manager schedules a short window from the web API,
// and the 1-minute cron activates it at its start and completes it at its end.
// Nothing posts to Slack for maintenance, so the assertions read the web API.
import type { Scenario } from "../harness.ts";
import { check, waitFor } from "../harness.ts";
import { sessionCookie, webApi } from "../app.ts";

interface Window {
  id: string;
  title: string;
  status: string;
}

export const maintenance: Scenario = {
  id: "maintenance",
  title: "Scheduled maintenance: cron activates and completes a window",
  async run(ctx) {
    const cookie = sessionCookie(ctx.cfg, ctx.actors.manager.userId, ctx.teamId);
    const title = `[E2E] ${ctx.runId} database maintenance`;
    const now = Date.now();
    // Start just after the next minute tick, end two ticks later.
    const startsAt = new Date(now + 20_000).toISOString();
    const endsAt = new Date(now + 140_000).toISOString();
    const statusOf = async (id: string): Promise<string | undefined> => {
      const res = await webApi(ctx.cfg, cookie, "GET", "/api/maintenance");
      check(res.ok, `GET /api/maintenance: HTTP ${res.status}`);
      const { windows } = (await res.json()) as { windows: Window[] };
      return windows.find((w) => w.id === id)?.status;
    };

    const id = await ctx.step("Manager schedules a window", async () => {
      const res = await webApi(ctx.cfg, cookie, "POST", "/api/maintenance", {
        title,
        body: "Harness-scheduled window; safe to ignore.",
        starts_at: startsAt,
        ends_at: endsAt,
      });
      const raw = await res.text();
      check(res.status === 201, `POST /api/maintenance: HTTP ${res.status} ${raw}`);
      const w = JSON.parse(raw) as Window;
      check(w.status === "scheduled", `expected scheduled, got ${w.status}`);
      return w.id;
    });

    await ctx.step("Cron activates it after the start", async () => {
      await waitFor("window active", async () => ((await statusOf(id)) === "active" ? true : undefined), 120_000, 5_000);
    });

    await ctx.step("Cron completes it after the end", async () => {
      await waitFor("window completed", async () => ((await statusOf(id)) === "completed" ? true : undefined), 150_000, 5_000);
    });
  },
};
