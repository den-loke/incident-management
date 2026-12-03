// Partner outage: a partner status page goes "major", the monitor posts an
// external (no-page) notice with a Create incident button, Support clicks it,
// the incident opens on the external path, and the partner recovering closes
// the alert. The status page itself is simulated through the practice API,
// which drives the same reconcile path as the 5-minute cron poll.
import type { Scenario } from "../harness.ts";
import { botMessages, check, waitFor } from "../harness.ts";
import { click, getIncident, setPartnerStatus } from "../app.ts";

const CREATE_PREFIX = "oncall_create_incident:";

export const partnerOutage: Scenario = {
  id: "partner-outage",
  title: "Partner outage: external notice, Support creates the incident, partner recovers",
  async run(ctx) {
    const partner = { id: `e2e-${ctx.runId.toLowerCase()}`, name: `[E2E] ${ctx.runId} Payments partner` };
    const since = String(Date.now() / 1000 - 5);

    const notice = await ctx.step("Partner reports a major outage; notice posted, nobody paged", async () => {
      const out = await setPartnerStatus(ctx.cfg, { ...partner, indicator: "major", description: "Major outage" });
      check(out.result === "firing", `expected firing, got ${JSON.stringify(out)}`);
      return waitFor("partner notice in the E2E channel", async () => {
        const msgs = await botMessages(ctx, ctx.cfg.channelId, since);
        return msgs.find((m) => JSON.stringify(m.blocks ?? []).includes(partner.name));
      }, 30_000);
    });

    await ctx.step("Polling again does not post a second notice", async () => {
      const out = await setPartnerStatus(ctx.cfg, { ...partner, indicator: "major", description: "Major outage" });
      check(out.result === "firing", `expected firing, got ${JSON.stringify(out)}`);
      await new Promise((r) => setTimeout(r, 3000));
      const msgs = await botMessages(ctx, ctx.cfg.channelId, since);
      const notices = msgs.filter((m) => JSON.stringify(m.blocks ?? []).includes(partner.name) && JSON.stringify(m.blocks ?? []).includes(CREATE_PREFIX));
      check(notices.length === 1, `expected 1 notice, saw ${notices.length}`);
    });

    const incident = await ctx.step("Support clicks Create incident; it opens on the external path", async () => {
      const button = (notice.blocks ?? []).flatMap((b) => b.elements ?? []).find((e) => e.action_id?.startsWith(CREATE_PREFIX));
      check(button?.action_id, `notice has no Create incident button: ${JSON.stringify(notice.blocks)}`);
      const res = await click(ctx.cfg, {
        userId: ctx.actors.support.userId,
        channelId: ctx.cfg.channelId,
        messageTs: notice.ts,
        actionId: button.action_id,
        value: button.value,
      });
      check(res.ok, `click: HTTP ${res.status}`);
      const promo = await waitFor("promotion message", async () => {
        const msgs = await botMessages(ctx, ctx.cfg.channelId, notice.ts);
        return msgs.find((m) => /promoted to incident/.test(m.text ?? "") && /INC-\d+/.test(m.text ?? ""));
      }, 45_000);
      const id = (promo.text ?? "").match(/INC-\d+/)![0];
      const channel = (promo.text ?? "").match(/<#(C[A-Z0-9]+)/)?.[1] ?? null;
      ctx.trackIncident(id, channel);
      const state = await getIncident(ctx.cfg, id);
      check(state.incident.name.includes(ctx.runId), `${id} is not ours: ${state.incident.name}`);
      check(state.incident.is_drill === 1, `${id} should be a drill`);
      check(state.incident.routing_path === "external", `expected external path, got ${state.incident.routing_path}`);
      check(state.incident.severity === "sev2", `expected sev2 from "major", got ${state.incident.severity}`);
      return state;
    });

    await ctx.step("Partner recovers; the alert closes", async () => {
      const out = await setPartnerStatus(ctx.cfg, { ...partner, indicator: "none" });
      check(out.result === "recovered", `expected recovered, got ${JSON.stringify(out)} (incident ${incident.incident.id})`);
    });
  },
};
