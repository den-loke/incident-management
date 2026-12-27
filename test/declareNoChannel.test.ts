import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setDeclareSlackClient, declareIncident, postIncidentUpdateWithResult, resolveIncident, slackPostWarning } from "../src/incidents/commands";
import { forceCloseIncident } from "../src/incidents/forceClose";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { SESSION_COOKIE, makeSession, signSession } from "../src/auth/session";

// #685: Slack failing to create the channel must not leave an open incident
// that nobody can update or close, and a drill must never count as real.

class FlakySlack extends FakeSlackClient {
  failCreates = 0;
  /** Runs inside every create, before it succeeds or fails. */
  onCreate?: () => Promise<void>;
  async createChannel(name: string): Promise<string> {
    await this.onCreate?.();
    if (this.failCreates > 0) {
      this.failCreates -= 1;
      throw new Error("slack conversations.create failed: ratelimited");
    }
    return super.createChannel(name);
  }
}

let slack: FlakySlack;
let n = 0;
const title = (base: string) => `${base} ${Date.now()}-${++n}`;
const E = env as any;

const row = (id: string) =>
  env.DB.prepare("SELECT status, is_drill, force_closed_at FROM incidents WHERE id = ?").bind(id).first<{ status: string; is_drill: number; force_closed_at: string | null }>();
const count = async (name: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS c FROM incidents WHERE name = ?").bind(name).first<{ c: number }>())!.c;

beforeEach(() => {
  slack = new FlakySlack();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setStakeholderSlackClient(() => slack);
  __setDeclareSlackClient(() => slack);
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setStakeholderSlackClient(undefined);
  __setDeclareSlackClient(undefined);
});

describe("declare when Slack can't create the channel (#685)", () => {
  it("opens the incident, says so where it was declared, and updates and resolve work", async () => {
    slack.failCreates = 1;
    const res = await declareIncident(E, title("No channel"), "Details", "sev2", undefined, { dedupe: true, sourceChannel: "C_SOURCE", declaredBy: "U0MANAGER1" });
    expect(res.channelId).toBeNull();
    const told = slack.posted.filter((p) => p.channel === "C_SOURCE");
    expect(told).toHaveLength(1);
    expect(told[0].text).toContain(`${res.incidentId} is open, but Slack couldn't create its channel`);

    const update = await postIncidentUpdateWithResult(E, res.incidentId, "Rolling back", "identified");
    expect(update.ok).toBe(true);
    expect(slackPostWarning(update)?.message).toContain("no Slack channel");
    expect((await row(res.incidentId))?.status).toBe("identified");

    await resolveIncident(E, res.incidentId, "Fixed");
    expect((await row(res.incidentId))?.status).toBe("resolved");
  });

  it("the two-person resolve works from the web", async () => {
    slack.failCreates = 1;
    const { incidentId } = await declareIncident(E, title("Two people"));
    const as = async (user: string, path: string) => {
      const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: user, team_id: "T_E2E", name: user }), "e2e-signing-secret")}`;
      return SELF.fetch(`https://example.com/api/incidents/${incidentId}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: cookie },
        body: "{}",
      });
    };
    expect((await as("U0REQUESTER", "resolve")).status).toBe(200);
    expect((await as("U0CONFIRMER", "resolve/confirm")).status).toBe(200);
    expect((await row(incidentId))?.status).toBe("resolved");
  });

  it("force close really closes it", async () => {
    slack.failCreates = 1;
    const res = await declareIncident(E, title("Accident"), undefined, "sev3");
    const out = await forceCloseIncident(E, res.incidentId, { actor: "web:U0MANAGER1", source: "web" }, "accidental");
    expect(out.result).toBe("closed");
    expect((await row(res.incidentId))?.status).toBe("resolved");
  });

  it("declaring the same title again creates the channel for the same incident", async () => {
    const name = title("Retry me");
    slack.failCreates = 1;
    const first = await declareIncident(E, name, undefined, "sev2", undefined, { dedupe: true });
    const second = await declareIncident(E, name, undefined, "sev2", undefined, { dedupe: true, declaredBy: "U0MANAGER1" });
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.channelId).toBeTruthy();
    expect(second.duplicate?.channelCreated).toBe(true);
    expect(await count(name)).toBe(1);
    // A working channel: mapped, with its card, the declarer in it, and updates post there.
    const map = await env.DB.prepare("SELECT channel, dashboard_ts FROM incident_channels WHERE incident_id = ?").bind(first.incidentId).all<{ channel: string; dashboard_ts: string | null }>();
    expect(map.results).toHaveLength(1);
    expect(map.results[0].channel).toBe(second.channelId);
    expect(slack.invited.some((i) => i.channel === second.channelId && i.userIds.includes("U0MANAGER1"))).toBe(true);
    expect(await postIncidentUpdateWithResult(E, first.incidentId, "Now in Slack")).toEqual({ ok: true });
    expect(slack.posted.some((p) => p.channel === second.channelId && p.text === "Now in Slack")).toBe(true);
    // A third is an ordinary duplicate.
    const third = await declareIncident(E, name, undefined, "sev2", undefined, { dedupe: true });
    expect(third.channelId).toBe(second.channelId);
    expect(third.duplicate?.channelCreated).toBeUndefined();
  });

  it("while Slack stays down, repeats keep pointing at the one open incident", async () => {
    const name = title("Slack down");
    slack.failCreates = 2;
    const first = await declareIncident(E, name, undefined, "sev3", undefined, { dedupe: true });
    const second = await declareIncident(E, name, undefined, "sev1", undefined, { dedupe: true, sourceChannel: "C_SOURCE" });
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.channelId).toBeNull();
    // The severity that wasn't applied is still said (#680, #686).
    expect(second.duplicate?.currentSeverity).toBe("sev3");
    expect(slack.posted.at(-1)?.text).toContain("You chose SEV1, but it is SEV3; change the severity on the incident page");
    expect(await count(name)).toBe(1);
  });

  it("two declares at once, with the first channel failing, end up in one incident with one channel", async () => {
    const name = title("Both at once");
    slack.failCreates = 1;
    const [a, b] = await Promise.all([1, 2].map(() => declareIncident(E, name, undefined, undefined, undefined, { dedupe: true })));
    expect(a.incidentId).toBe(b.incidentId);
    expect(await count(name)).toBe(1);
    expect(slack.created).toHaveLength(1);
  });

  it("the web declare answers 201 with a warning", async () => {
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: "T_E2E", name: "Den" }), "e2e-signing-secret")}`;
    slack.failCreates = 1;
    const res = await SELF.fetch("https://example.com/api/incidents", {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: title("Web no channel") }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { incidentId: string; warning?: string; message?: string };
    expect(body.warning).toBe("slack_channel_failed");
    expect(body.message).toContain(`${body.incidentId} is open`);
  });
});

describe("drill flag (#685)", () => {
  it.each([
    ["a tagged title", "[E2E] flagged early", {}],
    ["a practice declare", "Practice flagged early", { practice: true }],
  ])("%s is a drill before its channel exists, and when the channel fails", async (_what, base, origin) => {
    const name = title(base);
    let during: number | undefined;
    slack.onCreate = async () => {
      during = (await env.DB.prepare("SELECT is_drill FROM incidents WHERE name = ?").bind(name).first<{ is_drill: number }>())?.is_drill;
    };
    slack.failCreates = 1;
    const res = await declareIncident(E, name, undefined, undefined, undefined, origin);
    expect(during).toBe(1);
    expect((await row(res.incidentId))?.is_drill).toBe(1);
  });

  it("a real incident is not a drill", async () => {
    const res = await declareIncident(E, title("Real one"));
    expect((await row(res.incidentId))?.is_drill).toBe(0);
  });
});
