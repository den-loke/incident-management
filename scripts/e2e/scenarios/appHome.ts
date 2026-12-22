// The App Home tab, in normal and drills-only mode (#552). Slack can't read a
// person's Home tab back, so the run opens it with a signed app_home_opened
// event and reads what the app published from the test-only capture. Drills-only
// mode is switched on per request (test env + practice token), not for the
// whole shared test install.
import type { Scenario } from "../harness.ts";
import { check, waitFor } from "../harness.ts";
import { declareDrill, getHomeView, homeOpened, slash } from "../app.ts";

/** Open the Home tab and wait for a capture published after `since`, in the given mode. */
async function openHome(
  cfg: Parameters<typeof homeOpened>[0],
  userId: string,
  drillsOnly: boolean,
): Promise<string> {
  const since = new Date(Date.now() - 2_000).toISOString();
  const res = await homeOpened(cfg, userId, { drillsOnly });
  check(res.ok, `app_home_opened: HTTP ${res.status}`);
  const view = await waitFor(`${drillsOnly ? "drills-only" : "normal"} Home tab published`, async () => {
    const v = await getHomeView(cfg, userId);
    return v && v.drills_only === drillsOnly && v.published_at >= since ? v : null;
  });
  return JSON.stringify(view.blocks);
}

export const appHome: Scenario = {
  id: "app-home",
  title: "App Home tab in normal and drills-only mode",
  async run(ctx) {
    const me = ctx.actors.manager.userId;
    const title = `app home drill ${ctx.runId}`;

    await ctx.step("Normal Home tab: declare button, recent incidents, stakeholder button", async () => {
      const home = await openHome(ctx.cfg, me, false);
      check(home.includes("Declare incident"), "normal Home tab has no Declare incident button");
      check(home.includes("Recent incidents"), "normal Home tab has no Recent incidents section");
      check(home.includes("stakeholder"), "normal Home tab has no stakeholder button");
      check(!home.includes("Drill mode"), "normal Home tab shows the drill-mode notice");
    });

    const drill = await ctx.step("Start a drill", async () => {
      const d = await declareDrill(ctx.cfg, `[E2E] ${title}`);
      ctx.trackIncident(d.incidentId, d.channelId);
      return d;
    });

    await ctx.step("Drills-only Home tab lists the open drill under Recent drills", async () => {
      const home = await openHome(ctx.cfg, me, true);
      check(home.includes("Drill mode"), "drills-only Home tab has no drill-mode notice");
      check(home.includes("Start a drill"), "drills-only Home tab has no Start a drill button");
      check(home.includes("Recent drills"), "drills-only Home tab has no Recent drills section");
      check(home.includes(title), `Recent drills doesn't list ${drill.incidentId} (${title})`);
      check(!home.includes("No drills yet"), "Recent drills shows the empty state while a drill is open");
      check(!home.includes("stakeholder"), "drills-only Home tab still offers the stakeholder button");
    });

    await ctx.step("Normal Home tab hides drills", async () => {
      const home = await openHome(ctx.cfg, me, false);
      check(!home.includes(title), `normal Home tab lists drill ${drill.incidentId}`);
    });

    await ctx.step("Drills-only slash commands: /drill help and /incident refused", async () => {
      const help = await slash(ctx.cfg, { userId: me, channelId: ctx.cfg.channelId, command: "/drill", text: "help", drillsOnly: true });
      check(help.ok, `/drill help: HTTP ${help.status}`);
      const helpText = ((await help.json()) as { text?: string }).text ?? "";
      check(helpText.includes("Drill mode") && helpText.includes("/drill page"), `/drill help: ${helpText.slice(0, 120)}`);
      const inc = await slash(ctx.cfg, { userId: me, channelId: ctx.cfg.channelId, command: "/incident", text: "help", drillsOnly: true });
      const incText = ((await inc.json()) as { text?: string }).text ?? "";
      check(incText.includes("drills only") && incText.includes("/drill"), `/incident in drills-only: ${incText.slice(0, 120)}`);
    });
  },
};
