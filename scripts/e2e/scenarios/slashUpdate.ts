// Slash commands: `/incident update` and `/incident status` from inside the incident channel.
import type { Scenario } from "../harness.ts";
import { check, declareViaSlack, waitFor } from "../harness.ts";
import { getIncident, slash } from "../app.ts";

export const slashUpdate: Scenario = {
  id: "slash-update",
  title: "Engineer posts an update and moves status with /incident",
  async run(ctx) {
    const { engineer } = ctx.actors;
    const inc = await ctx.step("Manager declares by message", () => declareViaSlack(ctx, "loyalty points not accruing"));
    await ctx.step("Engineer joins", () => engineer.join(inc.channel));
    const text = `points job restarted ${ctx.runId}`;
    await ctx.step("/incident update", async () => {
      const res = await slash(ctx.cfg, { userId: engineer.userId, channelId: inc.channel, text: `update ${text}` });
      check(res.ok, `slash update: HTTP ${res.status}`);
      await waitFor("update on the timeline", async () =>
        (await getIncident(ctx.cfg, inc.id)).incident.updates.some((u) => u.body.includes(text)));
    });
    await ctx.step("/incident status identified", async () => {
      const res = await slash(ctx.cfg, { userId: engineer.userId, channelId: inc.channel, text: "status identified root cause is a stuck job" });
      check(res.ok, `slash status: HTTP ${res.status}`);
      await waitFor("status identified", async () => (await getIncident(ctx.cfg, inc.id)).incident.status === "identified");
    });
  },
};
