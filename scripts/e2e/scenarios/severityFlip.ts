// Severity changes mid-incident through natural-language @mentions, and the pinned
// dashboard follows.
import type { Scenario } from "../harness.ts";
import { botMessages, declareViaSlack, mention, waitFor } from "../harness.ts";
import { getIncident } from "../app.ts";

export const severityFlip: Scenario = {
  id: "severity-flip",
  title: "Severity goes SEV3 → SEV1 by @mention and the dashboard follows",
  async run(ctx) {
    const { manager, support } = ctx.actors;
    const inc = await ctx.step("Manager declares by message", () => declareViaSlack(ctx, "menu sync delayed for some venues"));
    await ctx.step("Support joins", () => support.join(inc.channel));
    await ctx.step("Support: this is sev3", async () => {
      await support.post(inc.channel, mention(ctx, "this is sev3"));
      await waitFor("severity sev3", async () => (await getIncident(ctx.cfg, inc.id)).incident.severity === "sev3");
    });
    await ctx.step("Manager: escalate to sev1", async () => {
      await manager.post(inc.channel, mention(ctx, "this is now sev1, all venues affected"));
      await waitFor("severity sev1", async () => (await getIncident(ctx.cfg, inc.id)).incident.severity === "sev1");
    });
    await ctx.step("Dashboard shows SEV1", () =>
      waitFor("dashboard text mentions SEV1", async () => {
        const msgs = await botMessages(ctx, inc.channel);
        return msgs.find((m) => (m.text ?? "").startsWith(inc.id) && /SEV1/.test(m.text ?? ""));
      }));
  },
};
