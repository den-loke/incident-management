import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routeSlackEvent } from "../src/slack/eventRouter";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setDeclareSlackClient, agoText, declareIncident, resolveIncident } from "../src/incidents/commands";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { titleKey } from "../src/counter";
import { activeRegions } from "../src/incidents/regions";
import { SESSION_COOKIE, makeSession, signSession } from "../src/auth/session";

// #147: the same title declared twice in quick succession (a double send, or
// two people noticing the same outage) must not open two incidents.

let slack: FakeSlackClient;
// Counter DO storage is shared across tests, so every title is unique per test.
let n = 0;
const title = (base: string) => `${base} ${Date.now()}-${++n}`;

function declareMsg(text: string, user: string, channel = "C_SOURCE") {
  return routeSlackEvent({ type: "event_callback", event: { type: "app_mention", text: `<@U_BOT> ${text}`, user, channel } } as any, env as any);
}

async function incidentCount(name: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM incidents WHERE name = ?").bind(name).first<{ c: number }>();
  return row?.c ?? 0;
}

beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setStakeholderSlackClient(() => slack);
  __setDeclareSlackClient(() => slack);
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setStakeholderSlackClient(undefined);
  __setDeclareSlackClient(undefined);
});

describe("duplicate declares (#147)", () => {
  it("folds a repeat of the same title into the open incident and says so", async () => {
    const name = title("Checkout down");
    const first = await declareMsg(`declare ${name}`, "U0MANAGER1");
    const second = await declareMsg(`declare ${name}`, "U0MANAGER1");

    expect(second.action).toBe("declared");
    expect(second.duplicate).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.channelId).toBe(first.channelId);
    expect(await incidentCount(name)).toBe(1);

    const pointer = slack.posted.filter((p) => p.channel === "C_SOURCE").at(-1)!;
    expect(pointer.text).toContain(`*${first.incidentId}* with this title was declared`);
    expect(pointer.text).toContain(`<#${first.channelId}>`);
    expect(pointer.text).toContain("use a different title");
    expect(slack.posted.some((p) => p.channel === first.channelId && p.text.includes("also declared"))).toBe(true);
  });

  it("treats case, spacing and trailing punctuation as the same title", async () => {
    const name = title("Payments degraded");
    const first = await declareMsg(`declare ${name}`, "U0MANAGER1");
    const second = await declareMsg(`declare   ${name.toUpperCase()}!`, "U0ENGINEER");
    expect(second.duplicate).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    // The second declarer is brought into the existing channel.
    expect(slack.invited.some((i) => i.channel === first.channelId && i.userIds.includes("U0ENGINEER"))).toBe(true);
  });

  it("two people declaring the same title at the same moment get one incident", async () => {
    const name = title("API latency spike");
    const [a, b] = await Promise.all([
      declareMsg(`declare ${name}`, "U0MANAGER1", "C_SOURCE"),
      declareMsg(`declare ${name}`, "U0ENGINEER", "C_OTHER"),
    ]);
    expect(a.incidentId).toBe(b.incidentId);
    expect([a.duplicate, b.duplicate].filter(Boolean)).toHaveLength(1);
    expect(await incidentCount(name)).toBe(1);
  });

  it("different titles still open separate incidents", async () => {
    const a = await declareMsg(`declare ${title("Login broken")}`, "U0MANAGER1");
    const b = await declareMsg(`declare ${title("Search broken")}`, "U0MANAGER1");
    expect(b.duplicate).toBeUndefined();
    expect(b.incidentId).not.toBe(a.incidentId);
  });

  it("opens a new incident when the earlier one with that title is already resolved", async () => {
    const name = title("Flaky webhook");
    const first = await declareMsg(`declare ${name}`, "U0MANAGER1");
    await resolveIncident(env as any, first.incidentId!, "Fixed");
    const second = await declareMsg(`declare ${name}`, "U0MANAGER1");
    expect(second.duplicate).toBeUndefined();
    expect(second.incidentId).not.toBe(first.incidentId);
  });

  it("two declares at once after a resolve open one new incident, not two (#679)", async () => {
    const name = title("Flaky again");
    const first = await declareMsg(`declare ${name}`, "U0MANAGER1");
    await resolveIncident(env as any, first.incidentId!, "Fixed");
    const [a, b] = await Promise.all([declareMsg(`declare ${name}`, "U0MANAGER1"), declareMsg(`declare ${name}`, "U0MANAGER2")]);
    expect(a.incidentId).toBe(b.incidentId);
    expect(a.incidentId).not.toBe(first.incidentId);
    expect([a.duplicate, b.duplicate].filter(Boolean)).toHaveLength(1);
    expect(await incidentCount(name)).toBe(2);
  });

  it("paths without dedupe (alerts, practice API) are unchanged", async () => {
    const name = title("Alert storm");
    const a = await declareIncident(env as any, name);
    const b = await declareIncident(env as any, name);
    expect(b.incidentId).not.toBe(a.incidentId);
    expect(b.duplicate).toBeUndefined();
  });

  it("the web declare refuses a duplicate with a 409 naming the existing incident", async () => {
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: "T_E2E", name: "Den" }), "e2e-signing-secret")}`;
    const name = title("Web double submit");
    const post = () =>
      SELF.fetch("https://example.com/api/incidents", {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: cookie },
        body: JSON.stringify({ name }),
      });
    const first = await post();
    expect(first.status).toBe(201);
    const { incidentId } = (await first.json()) as { incidentId: string };
    const second = await post();
    expect(second.status).toBe(409);
    const body = (await second.json()) as { error: string; message: string; incidentId: string };
    expect(body.error).toBe("duplicate");
    expect(body.incidentId).toBe(incidentId);
    expect(body.message).toContain(`${incidentId} with this title was declared`);
  });
});

describe("details of a repeat declare that aren't applied (#690)", () => {
  const again = (name: string, body?: string, routingPath?: any, regions?: any) =>
    declareIncident(env as any, name, body, undefined, routingPath, { dedupe: true, regions });

  it("reports a different description, and not a retry with the same one", async () => {
    const name = title("Exports down");
    const first = await again(name, "Exports time out");
    const second = await again(name, "Imports are failing too");
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.duplicate?.notSaved).toEqual({ description: true });
    expect(second.duplicate?.notSavedNote).toContain("Your description wasn't saved");
    expect(slack.posted.some((p) => p.channel === first.channelId && p.text.includes("Their description wasn't saved"))).toBe(true);

    expect((await again(name, "Exports time out")).duplicate?.notSaved).toBeUndefined();
    const plain = await again(name);
    expect(plain.duplicate).toBeDefined();
    expect(plain.duplicate?.notSavedNote).toBeUndefined();
  });

  it("reports regions and a response choice only when they differ", async () => {
    const [r1, r2] = activeRegions().map((r) => r.id);
    const name = title("Region down");
    await again(name, undefined, "internal", [r1]);
    expect((await again(name, undefined, "internal", [r1])).duplicate?.notSaved).toBeUndefined();
    const other = await again(name, undefined, "support", [r2]);
    expect(other.duplicate?.notSaved).toEqual({
      regions: { asked: [r2], current: [r1] },
      routingPath: { asked: "support", current: "internal" },
    });
    expect(other.duplicate?.notSavedNote).toContain("weren't applied");
  });

  it("the web 409 says the description wasn't saved", async () => {
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: "T_E2E", name: "Den" }), "e2e-signing-secret")}`;
    const name = title("Web repeat");
    const post = (body: string) =>
      SELF.fetch("https://example.com/api/incidents", {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: cookie },
        body: JSON.stringify({ name, body }),
      });
    expect((await post("First report")).status).toBe(201);
    const second = await post("Second report");
    expect(second.status).toBe(409);
    expect(((await second.json()) as { message: string }).message).toContain("Your description wasn't saved");
    const retry = await post("First report");
    expect(((await retry.json()) as { message: string }).message).not.toContain("description");
  });
});

describe("titleKey / agoText", () => {
  it("normalizes titles", () => {
    expect(titleKey("  Checkout   DOWN!! ")).toBe("checkout down");
    expect(titleKey("Checkout down.")).toBe(titleKey("checkout down"));
    expect(titleKey("Checkout down v2")).not.toBe(titleKey("checkout down"));
  });
  it("ignores zero-width characters inside the title (#515)", () => {
    expect(titleKey("Checkout\u200B down")).toBe(titleKey("Checkout down"));
    expect(titleKey("Check\u2060out down")).toBe(titleKey("Checkout down"));
    expect(titleKey("Checkout \uFEFFdown\u200C")).toBe(titleKey("Checkout down"));
    expect(titleKey("Check\u200Dout down")).toBe(titleKey("Checkout down"));
    // A joiner inside an emoji sequence is visible, so it still counts.
    expect(titleKey("Laptop 👩\u200D💻 down")).not.toBe(titleKey("Laptop 👩💻 down"));
  });
  it("words the age", () => {
    expect(agoText(1_000)).toBe("1 second ago");
    expect(agoText(3_400)).toBe("3 seconds ago");
    expect(agoText(125_000)).toBe("2 minutes ago");
  });

  it("says so when a repeat declare chose a different severity, and keeps the severity (#680)", async () => {
    const name = title("Search down");
    const first = await declareIncident(env as any, name, undefined, "sev3", undefined, { dedupe: true, sourceChannel: "C_SOURCE" });
    const second = await declareIncident(env as any, name, undefined, "sev1", undefined, { dedupe: true, sourceChannel: "C_SOURCE" });
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.duplicate?.severityNote).toContain("SEV1");
    expect(second.duplicate?.notice).toContain("SEV3");
    const sev = await env.DB.prepare("SELECT severity FROM incidents WHERE id = ?").bind(first.incidentId).first<{ severity: string }>();
    expect(sev?.severity).toBe("sev3");
    expect(slack.posted.some((p) => p.channel === first.channelId && p.text.includes("They chose SEV1; this incident is SEV3"))).toBe(true);
    // Same severity or none chosen: today's message.
    const same = await declareIncident(env as any, name, undefined, "sev3", undefined, { dedupe: true });
    const none = await declareIncident(env as any, name, undefined, undefined, undefined, { dedupe: true });
    expect(same.duplicate?.severityNote).toBeUndefined();
    expect(none.duplicate?.severityNote).toBeUndefined();
  });

  it("returns the current severity and names an agent declarer on a repeat (#686)", async () => {
    const name = title("Cache down");
    const first = await declareIncident(env as any, name, undefined, "sev3", undefined, { dedupe: true });
    const second = await declareIncident(env as any, name, undefined, "sev1", undefined, {
      dedupe: true,
      declarerLabel: ":robot_face: _bot (agent)_",
    });
    expect(second.duplicate?.currentSeverity).toBe("sev3");
    expect(second.duplicate?.severityNote).toContain("SEV1");
    expect(slack.posted.some((p) => p.channel === first.channelId && p.text.includes(":robot_face: _bot (agent)_ also declared"))).toBe(true);
    const same = await declareIncident(env as any, name, undefined, "sev3", undefined, { dedupe: true });
    expect(same.duplicate?.currentSeverity).toBe("sev3");
    expect(same.duplicate?.severityNote).toBeUndefined();
  });
});

describe("declare descriptions from agents and the web (#689)", () => {
  it("web declare shows a mention and a labelled link in the description as plain text", async () => {
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: "U1", team_id: "T_E2E", name: "Den" }), "e2e-signing-secret")}`;
    const res = await SELF.fetch("https://example.com/api/incidents", {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: title("Defuse web"), body: "ask <@U0ABC123> see <https://example.com/real|status page>" }),
    });
    expect(res.status).toBe(201);
    const text = slack.posted.map((p) => p.text).join("\n");
    expect(text).toContain("ask @U0ABC123 see status page (https://example.com/real)");
    expect(text).not.toContain("<@U0ABC123>");
  });
});
