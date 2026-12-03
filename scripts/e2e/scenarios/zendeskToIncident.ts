// A Zendesk ticket arrives by webhook, becomes an alert, Support promotes it to an
// incident with the Create-incident button, and solving the ticket closes the alert.
import type { Scenario } from "../harness.ts";
import { check, waitFor } from "../harness.ts";
import { click, getIncident, sendZendesk, sessionCookie, webApi } from "../app.ts";

export const zendeskToIncident: Scenario = {
  id: "zendesk-to-incident",
  title: "Zendesk ticket → alert → Support creates the incident → ticket solved closes the alert",
  async run(ctx) {
    if (!process.env.ZENDESK_WEBHOOK_SECRET) throw new Error("skipped: ZENDESK_WEBHOOK_SECRET not set");
    const { support } = ctx.actors;
    const ticketId = `e2e-${ctx.runId}`;
    const subject = `[E2E] ${ctx.runId} customers can't redeem vouchers`;

    const alertId = await ctx.step("Ticket webhook creates an alert", async () => {
      const res = await sendZendesk(ctx.cfg, { ticket: { id: ticketId, subject, priority: "high", status: "open" } });
      const body = (await res.json()) as { result: string; alert?: { id: string } };
      check(res.status === 201 && body.result === "created" && body.alert, `expected created/201, got ${res.status} ${JSON.stringify(body)}`);
      return body.alert!.id;
    });

    const incidentId = await ctx.step("Support clicks Create incident", async () => {
      const res = await click(ctx.cfg, {
        userId: support.userId, channelId: ctx.cfg.channelId, actionId: `oncall_create_incident:${alertId}`, value: alertId,
      });
      check(res.ok, `create-incident click: HTTP ${res.status}`);
      const cookie = sessionCookie(ctx.cfg, support.userId, ctx.teamId);
      return waitFor("alert linked to an incident", async () => {
        const oncall = (await (await webApi(ctx.cfg, cookie, "GET", "/api/oncall")).json()) as { open_alerts: { id: string; incident_id: string | null }[] };
        return oncall.open_alerts.find((a) => a.id === alertId)?.incident_id ?? null;
      }, 45_000);
    });

    await ctx.step("The incident is a drill with the ticket subject", async () => {
      const st = await getIncident(ctx.cfg, incidentId);
      ctx.trackIncident(incidentId, st.incident.channel);
      check(st.incident.name === subject, `name: ${st.incident.name}`);
      check(st.incident.is_drill === 1, "incident from an [E2E] ticket should be a drill");
    });

    await ctx.step("Ticket solved resolves the alert", async () => {
      const res = await sendZendesk(ctx.cfg, { ticket: { id: ticketId, status: "solved" } });
      const body = (await res.json()) as { result: string };
      check(body.result === "resolved", `expected resolved, got ${JSON.stringify(body)}`);
    });
  },
};
