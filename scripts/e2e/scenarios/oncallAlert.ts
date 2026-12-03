// On-call: an HMAC-signed alert is created, a repeat is deduplicated, and a
// recovery resolves it. Routed external so nobody gets paged by the harness.
import type { Scenario } from "../harness.ts";
import { botMessages, check, waitFor } from "../harness.ts";
import { sendAlert } from "../app.ts";

export const oncallAlert: Scenario = {
  id: "oncall-alert",
  title: "Signed alert: create, dedupe, recover",
  async run(ctx) {
    if (!ctx.cfg.alertSecret) throw new Error("skipped: ONCALL_ALERT_SECRET not set");
    const dedup = `e2e-${ctx.runId}`;
    const alert = { title: `[E2E] ${ctx.runId} partner API degraded`, severity: "sev3", dedup_key: dedup, route: "external" };
    const since = String(Date.now() / 1000 - 5);
    await ctx.step("Alert fires; external notice posted, nobody paged", async () => {
      const res = await sendAlert(ctx.cfg, alert);
      const body = (await res.json()) as { result: string };
      check(res.status === 201 && body.result === "created", `expected created/201, got ${res.status} ${JSON.stringify(body)}`);
      await waitFor("external notice in the E2E channel", async () => {
        const msgs = await botMessages(ctx, ctx.cfg.channelId, since);
        return msgs.find((m) => JSON.stringify(m.blocks ?? []).includes(alert.title) && /Routed external/.test(JSON.stringify(m.blocks ?? [])));
      }, 30_000);
    });
    await ctx.step("Same alert again is deduplicated", async () => {
      const body = (await (await sendAlert(ctx.cfg, alert)).json()) as { result: string };
      check(body.result === "deduped", `expected deduped, got ${JSON.stringify(body)}`);
    });
    await ctx.step("Recovery resolves it", async () => {
      const body = (await (await sendAlert(ctx.cfg, { dedup_key: dedup, status: "resolved" })).json()) as { result: string };
      check(body.result === "resolved", `expected resolved, got ${JSON.stringify(body)}`);
    });
  },
};
