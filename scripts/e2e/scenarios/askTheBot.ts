// Grounded Q&A: a stakeholder asks the bot about a live incident.
import type { Scenario } from "../harness.ts";
import { botAnswers, check, declareViaSlack, mention, waitFor } from "../harness.ts";

export const askTheBot: Scenario = {
  id: "ask-the-bot",
  title: "Support asks the bot for status and gets an answer grounded in the incident",
  async run(ctx) {
    const { engineer, support } = ctx.actors;
    const inc = await ctx.step("Manager declares by message", () => declareViaSlack(ctx, "gift card balance lookups timing out"));
    await ctx.step("Engineer joins and posts findings", async () => {
      await engineer.join(inc.channel);
      await engineer.post(inc.channel, "Seeing timeouts from the balance service since 10:02, looking at the connection pool");
    });
    await ctx.step("Support asks the bot what's happening", async () => {
      await support.join(inc.channel);
      const ts = await support.post(inc.channel, mention(ctx, "what is the current status and who is leading?"));
      const answer = await waitFor("bot answers", async () => {
        // The answer is a threaded reply under the question, which channel history never returns.
        const msgs = await botAnswers(ctx, inc.channel, ts);
        return msgs.find((m) => m.thread_ts === ts || (m.text ?? "").includes(`<@${support.userId}>`));
      }, 60_000);
      check(/investigating|status/i.test(answer.text ?? ""), `answer doesn't mention the status: ${answer.text}`);
    });
  },
};
