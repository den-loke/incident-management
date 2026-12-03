// SEV1 lifecycle with the two-person resolve guard, all through real Slack except
// the button clicks (signed block_actions, since a user token can't click).
import type { Scenario } from "../harness.ts";
import { botMessages, check, declareViaSlack, mention, sleep, waitFor } from "../harness.ts";
import { click, getIncident } from "../app.ts";

export const sev1Lifecycle: Scenario = {
  id: "sev1-lifecycle",
  title: "SEV1: declare, claim both leads, escalate severity, update, self-confirm refused, other-person confirm",
  async run(ctx) {
    const { manager, engineer, support } = ctx.actors;
    const inc = await ctx.step("Manager declares by message", () => declareViaSlack(ctx, "checkout payments failing"));

    await ctx.step("Engineer and Support join the channel", async () => {
      await engineer.join(inc.channel);
      await support.join(inc.channel);
    });

    await ctx.step("Engineer claims Engineering Lead, Support claims Customer Support Lead", async () => {
      for (const [actor, role] of [[engineer, "engineering_lead"], [support, "customer_support_lead"]] as const) {
        const res = await click(ctx.cfg, { userId: actor.userId, channelId: inc.channel, actionId: `claim_role:${role}`, value: role });
        check(res.ok, `claim ${role}: HTTP ${res.status}`);
      }
      await waitFor("dashboard shows both leads", async () => {
        const msgs = await botMessages(ctx, inc.channel);
        return msgs.find((m) => (m.text ?? "").includes(`<@${engineer.userId}>`) && (m.text ?? "").includes(`<@${support.userId}>`));
      });
    });

    await ctx.step("Manager @mentions: set severity to sev1", async () => {
      await manager.post(inc.channel, mention(ctx, "set severity to sev1"));
      await waitFor("severity sev1", async () => (await getIncident(ctx.cfg, inc.id)).incident.severity === "sev1");
    });

    const updateText = `rolled back deploy ${ctx.runId}`;
    await ctx.step("Engineer @mentions an update", async () => {
      await engineer.post(inc.channel, mention(ctx, `post an update: ${updateText}`));
      await waitFor("update on the timeline", async () =>
        (await getIncident(ctx.cfg, inc.id)).incident.updates.some((u) => u.body.includes(updateText)));
    });

    const request = await ctx.step("Engineer requests resolve", async () => {
      const ts = await engineer.post(inc.channel, mention(ctx, "resolve, rollback fixed it"));
      return waitFor("resolve request posted", async () => {
        const msgs = await botMessages(ctx, inc.channel, ts);
        return msgs.find((m) => /resolve requested/i.test(m.text ?? "") || /requested by/i.test(m.text ?? ""));
      });
    });

    await ctx.step("Engineer's own ✅ is ignored", async () => {
      await engineer.react(inc.channel, request.ts, "white_check_mark").catch(() => {});
      const res = await click(ctx.cfg, { userId: engineer.userId, channelId: inc.channel, messageTs: request.ts, actionId: "confirm_resolve" });
      check(res.ok, `self-confirm click: HTTP ${res.status}`);
      await sleep(5_000);
      const st = await getIncident(ctx.cfg, inc.id);
      check(st.incident.status !== "resolved", "incident resolved by the requester alone");
    });

    await ctx.step("Support Lead confirms, incident resolves", async () => {
      const res = await click(ctx.cfg, { userId: support.userId, channelId: inc.channel, messageTs: request.ts, actionId: "confirm_resolve" });
      check(res.ok, `confirm click: HTTP ${res.status}`);
      await waitFor("status resolved", async () => (await getIncident(ctx.cfg, inc.id)).incident.status === "resolved");
    });
  },
};
