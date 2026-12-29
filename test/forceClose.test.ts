import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { __setIncidentClientOverrides, __resetIncidentClientOverrides } from "../src/incident";
import { __setDeclareSlackClient } from "../src/incidents/commands";
import { declareIncident } from "./declareHelper";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { __setControlsSlackClient, forceCloseModalView, handleControlAction, CONTROL_FORCE_CLOSE_ACTION } from "../src/incidents/controls";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { handleSlackCommand, __setCommandsSlackClient } from "../src/slack/commands";
import { handleSlackInteractivity } from "../src/slack/interactivity";
import {
  FORCE_CLOSE_CONFIRM_ACTION,
  FORCE_CLOSE_METRICS_WARNING,
  forceCloseIncident,
  isLowestSeverity,
  parseForceCloseReason,
  reasonProblem,
} from "../src/incidents/forceClose";
import { requestResolve, confirmResolve, getResolutionRequest } from "../src/incidents/jointResolve";
import { claimForceClose, swapSeverity } from "../src/incidents/store";
import { setSeverity } from "../src/incidents/severity";
import { configureSeverityScheme } from "../src/status/severityScheme";
import { listIncidentHistory } from "../src/reporting/followups";
import { D1Db } from "../src/status/d1";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import type { Env } from "../src/env";

// Force close (#557).
const E = env as unknown as Env;
const SIGNING = "e2e-signing-secret";
const CLOSER = "U0FCCLOSER1";
const DECLARER = "U0FCDECLAR1";
const created: string[] = [];
let slack: FakeSlackClient;

beforeEach(() => {
  slack = new FakeSlackClient();
  __setIncidentClientOverrides({ slack: () => slack, summarizer: () => new FakeSummarizer() });
  __setDeclareSlackClient(() => slack);
  __setDashboardSlackClient(() => slack);
  __setControlsSlackClient(() => slack);
  __setStakeholderSlackClient(() => slack);
  __setCommandsSlackClient(() => slack);
});
afterEach(() => {
  __resetIncidentClientOverrides();
  __setDeclareSlackClient(undefined);
  __setDashboardSlackClient(undefined);
  __setControlsSlackClient(undefined);
  __setStakeholderSlackClient(undefined);
  __setCommandsSlackClient(undefined);
  configureSeverityScheme({});
});
afterAll(async () => {
  for (const id of created) {
    for (const t of ["incident_updates", "incident_roles", "incident_channels", "incident_messages", "incident_resolution_requests", "postmortems"]) {
      await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
    }
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
  }
});

async function declare(name: string, severity: "sev1" | "sev2" | "sev3" = "sev3") {
  const r = await declareIncident(E, name, undefined, severity);
  created.push(r.incidentId);
  return r;
}
const row = (id: string) =>
  env.DB.prepare("SELECT status, severity, force_closed_at, force_closed_by, force_close_reason, force_close_note FROM incidents WHERE id = ?")
    .bind(id).first<Record<string, string | null>>();

async function signedSlack(path: string, body: string): Promise<Response> {
  const ts = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SIGNING), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${body}`));
  const sig = "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://x${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": sig },
    body,
  }) as unknown as Response;
}

describe("force close (#557)", () => {
  it("reasons, required details, and the lowest-severity rule in each scheme", () => {
    expect(parseForceCloseReason("Accidental")).toBe("accidental");
    expect(parseForceCloseReason("not-real")).toBe("not_real");
    expect(parseForceCloseReason("dup")).toBe("duplicate");
    expect(parseForceCloseReason("whatever")).toBeNull();
    expect(reasonProblem(null, "")).toContain("Pick a reason");
    expect(reasonProblem("other", "")).toContain("Other");
    expect(reasonProblem("duplicate", "same thing")).toContain("INC-12");
    expect(reasonProblem("duplicate", "dup of INC-7")).toBeNull();
    expect(reasonProblem("accidental", "")).toBeNull();
    // SEV1–3: SEV3 is lowest (an unpickable 4th tier counts too).
    expect(isLowestSeverity("sev3")).toBe(true);
    expect(isLowestSeverity("sev4")).toBe(true);
    expect(isLowestSeverity("sev2")).toBe(false);
    // P0–P3: P3 (sev4) is lowest, so P2 (sev3) must be lowered first.
    configureSeverityScheme({ SEVERITY_SCHEME: "p0" });
    expect(isLowestSeverity("sev4")).toBe(true);
    expect(isLowestSeverity("sev3")).toBe(false);
  });

  it("refuses above the lowest severity, and without a valid reason, changing nothing", async () => {
    const { incidentId } = await declare("force close refusals", "sev2");
    const by = { actor: `slack:${CLOSER}`, source: "slack" as const };
    const high = await forceCloseIncident(E, incidentId, by, "accidental");
    expect(high.result).toBe("not_lowest");
    expect((high as { message: string }).message).toContain("lower its severity first");
    await env.DB.prepare("UPDATE incidents SET severity = 'sev3' WHERE id = ?").bind(incidentId).run();
    expect((await forceCloseIncident(E, incidentId, by, undefined)).result).toBe("invalid");
    expect((await forceCloseIncident(E, incidentId, by, "other", "")).result).toBe("invalid");
    expect((await forceCloseIncident(E, incidentId, by, "duplicate", "same")).result).toBe("invalid");
    expect((await row(incidentId))?.status).not.toBe("resolved");
    expect((await row(incidentId))?.force_closed_at).toBeNull();
  });

  it("closes, logs it everywhere, cancels a pending resolve, skips the post-mortem, and DMs the declarer", async () => {
    const { incidentId, channelId } = await declare("force close happy path");
    await env.DB.prepare("INSERT INTO audit_log (id, actor, action, target_type, target_id, source) VALUES (?, ?, 'incident.declare', 'incident', ?, 'slack')")
      .bind(`al_fc_${incidentId}`, `slack:${DECLARER}`, incidentId).run();
    await env.DB.prepare("INSERT INTO incident_resolution_requests (incident_id, requested_by, requested_at, note) VALUES (?, ?, ?, NULL)")
      .bind(incidentId, "U0SOMEONE01", new Date().toISOString()).run();

    const { incidentId: original } = await declare("force close happy path original");
    const note = `Duplicate of ${original}`;
    const out = await forceCloseIncident(E, incidentId, { actor: `web:${CLOSER}`, source: "web" }, "duplicate", note);
    expect(out).toEqual({ result: "closed", drill: false });
    const r = await row(incidentId);
    expect(r).toMatchObject({ status: "resolved", force_closed_by: `web:${CLOSER}`, force_close_reason: "duplicate", force_close_note: note });
    expect(r?.force_closed_at).toBeTruthy();
    const last = await env.DB.prepare("SELECT body, status FROM incident_updates WHERE incident_id = ? ORDER BY created_at DESC LIMIT 1")
      .bind(incidentId).first<{ body: string; status: string }>();
    expect(last).toEqual({ status: "resolved", body: `This incident was force closed by <@${CLOSER}>. Reason: Duplicate: ${note}` });
    expect(slack.posted.some((p) => p.channel === channelId && p.text.startsWith(":no_entry_sign: This incident was force closed"))).toBe(true);
    expect(slack.posted.some((p) => p.text.includes("Incident resolved"))).toBe(false);
    const audit = await env.DB.prepare("SELECT actor, source FROM audit_log WHERE action = 'incident.force_close' AND target_id = ?").bind(incidentId).first();
    expect(audit).toEqual({ actor: `web:${CLOSER}`, source: "web" });
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM incident_resolution_requests WHERE incident_id = ? AND confirmed_at IS NULL").bind(incidentId).first<{ n: number }>();
    expect(pending!.n).toBe(0);
    const pm = await env.DB.prepare("SELECT COUNT(*) AS n FROM postmortems WHERE incident_id = ?").bind(incidentId).first<{ n: number }>();
    expect(pm!.n).toBe(0);
    expect(slack.posted.some((p) => p.channel === DECLARER && p.text.includes(`force closed *${incidentId}*`))).toBe(true);
    // The card says Force closed.
    const card = [...slack.updated, ...slack.postedBlocks].map((u) => JSON.stringify(u.blocks)).join(" ");
    expect(card).toContain("Force closed");
    // Once only.
    expect((await forceCloseIncident(E, incidentId, { actor: `web:${CLOSER}`, source: "web" }, "accidental")).result).toBe("resolved");
  });

  it("duplicate: refuses itself, one that doesn't exist, and one that was force closed, changing nothing (#576)", async () => {
    const by = { actor: `slack:${CLOSER}`, source: "slack" as const };
    const a = (await declare("force close dup checks a")).incidentId;
    const b = (await declare("force close dup checks b")).incidentId;
    const dup = (id: string, note: string) => forceCloseIncident(E, id, by, "duplicate", note);
    expect(await dup(a, a.toLowerCase())).toMatchObject({ result: "invalid", message: expect.stringContaining(`${a} can't be a duplicate of itself`) });
    expect(await dup(a, "INC-99999999")).toMatchObject({ result: "invalid", message: expect.stringContaining("INC-99999999 doesn't exist") });
    expect(await row(a)).toMatchObject({ force_closed_at: null, force_close_reason: null });
    expect((await row(a))?.status).not.toBe("resolved");
    // One usable incident among those named is enough, in any case.
    expect((await dup(a, `${a} repeats ${b.toLowerCase()}`)).result).toBe("closed");
    // The pair can't be closed as duplicates of each other.
    expect(await dup(b, a)).toMatchObject({ result: "invalid", message: expect.stringContaining(`${a} was itself force closed`) });
    expect((await row(b))?.force_closed_at).toBeNull();
  });

  it("duplicate: a normally resolved incident is a valid target (#576)", async () => {
    const original = (await declare("force close dup resolved original")).incidentId;
    const { incidentId } = await declare("force close dup of resolved");
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(original).run();
    expect((await forceCloseIncident(E, incidentId, { actor: `web:${CLOSER}`, source: "web" }, "duplicate", original)).result).toBe("closed");
  });

  it("duplicate: the claim itself refuses once the incident it repeats is force closed (#576)", async () => {
    const a = (await declare("force close dup race a")).incidentId;
    const b = (await declare("force close dup race b")).incidentId;
    const claim = (id: string, of: string) =>
      claimForceClose(E, id, { at: new Date().toISOString(), by: `web:${CLOSER}`, reason: "duplicate", note: of, severity: "sev3", duplicateOf: [of] });
    // Both passed the checks before either was written: only the first gets it.
    expect(await claim(a, b)).toBe(1);
    expect(await claim(b, a)).toBe(0);
    expect((await row(b))?.force_closed_at).toBeNull();
  });

  it("a severity change can't land once the force close is claimed (#630)", async () => {
    const { incidentId } = await declare("force close then severity");
    const claim = { at: new Date().toISOString(), by: `web:${CLOSER}`, reason: "accidental", note: null, severity: "sev3" as const, duplicateOf: null };
    expect(await claimForceClose(E, incidentId, claim)).toBe(1);
    // Claimed, but the Durable Object hasn't resolved it yet: this is the window.
    expect((await row(incidentId))?.status).not.toBe("resolved");
    expect(await swapSeverity(E, incidentId, "sev3", "sev1")).toBe(false);
    const posts = slack.posted.length;
    expect(await setSeverity(E, incidentId, "sev1", `web:${DECLARER}`)).toBe("resolved");
    expect((await row(incidentId))?.severity).toBe("sev3");
    expect(slack.posted.length).toBe(posts);
  });

  it("a resolve request can't land once the force close is claimed, and a stray one can't be confirmed (#720)", async () => {
    const { incidentId, channelId } = await declare("force close then resolve request");
    const claim = { at: new Date().toISOString(), by: `web:${CLOSER}`, reason: "accidental", note: null, severity: "sev3" as const, duplicateOf: null };
    expect(await claimForceClose(E, incidentId, claim)).toBe(1);
    const posts = slack.posted.length;
    expect(await requestResolve(E, incidentId, channelId, `web:${DECLARER}`, "fixed")).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM incident_resolution_requests WHERE incident_id = ?").bind(incidentId).first()).toBeNull();
    expect(slack.posted.length).toBe(posts);
    // A request that got in before the claim and survives is refused on confirm.
    await env.DB.prepare("INSERT INTO incident_resolution_requests (incident_id, requested_by, note) VALUES (?, ?, NULL)").bind(incidentId, `web:${DECLARER}`).run();
    expect(await confirmResolve(E, incidentId, `web:${CLOSER}`)).toEqual({ ok: false, reason: "no_request" });
    expect((await row(incidentId))?.status).not.toBe("resolved");
    expect(await getResolutionRequest(E, incidentId)).toBeNull();
  });

  it("the claim refuses when the severity was raised after it was checked (#630)", async () => {
    const { incidentId } = await declare("severity then force close");
    expect(await setSeverity(E, incidentId, "sev1", `web:${DECLARER}`)).toBe("changed");
    const claim = { at: new Date().toISOString(), by: `web:${CLOSER}`, reason: "accidental", note: null, severity: "sev3" as const, duplicateOf: null };
    expect(await claimForceClose(E, incidentId, claim)).toBe(0);
    expect((await row(incidentId))?.force_closed_at).toBeNull();
  });

  it("racing a force close and a severity raise never leaves it force closed above the lowest (#630)", async () => {
    const { incidentId } = await declare("force close race");
    const [closed, raised] = await Promise.all([
      forceCloseIncident(E, incidentId, { actor: `web:${CLOSER}`, source: "web" }, "accidental"),
      setSeverity(E, incidentId, "sev1", `web:${DECLARER}`),
    ]);
    const after = await row(incidentId);
    if (closed.result === "closed") {
      expect(raised).toBe("resolved");
      expect(after).toMatchObject({ status: "resolved", severity: "sev3" });
    } else {
      expect(closed.result).toBe("not_lowest");
      expect(raised).toBe("changed");
      expect(after).toMatchObject({ severity: "sev1", force_closed_at: null });
    }
  });

  it("slash: a duplicate of an incident that doesn't exist is refused before the confirm prompt (#576)", async () => {
    const { channelId } = await declare("force close slash dup");
    const body = new URLSearchParams({ command: "/incident", text: "force-close duplicate INC-99999999", user_id: CLOSER, channel_id: channelId, trigger_id: "t" }).toString();
    const ctx = createExecutionContext();
    const res = await handleSlackCommand(await signedSlack("/slack/commands", body) as unknown as Request, E, ctx);
    await waitOnExecutionContext(ctx);
    const text = await res.text();
    expect(text).toContain("INC-99999999 doesn't exist");
    expect(text).not.toContain(FORCE_CLOSE_CONFIRM_ACTION);
  });

  it("is left out of history (metrics) but stays on the incident page", async () => {
    const { incidentId } = await declare("force close metrics");
    await forceCloseIncident(E, incidentId, { actor: `slack:${CLOSER}`, source: "slack" }, "not_real");
    const history = await listIncidentHistory(new D1Db(env.DB), { limit: 500 });
    expect(history.some((h) => h.id === incidentId)).toBe(false);
    expect((await row(incidentId))?.status).toBe("resolved");
  });

  it("slash: asks first (with the warning), and only the confirm click closes it", async () => {
    const { incidentId, channelId } = await declare("force close slash");
    const body = new URLSearchParams({ command: "/incident", text: "force-close accidental fat-fingered the declare", user_id: CLOSER, channel_id: channelId, trigger_id: "t" }).toString();
    let ctx = createExecutionContext();
    const res = await handleSlackCommand(await signedSlack("/slack/commands", body) as unknown as Request, E, ctx);
    await waitOnExecutionContext(ctx);
    const reply = (await res.json()) as { text: string; blocks: { elements?: { action_id: string; value?: string }[]; text?: { text: string } }[] };
    expect(reply.blocks[0].text?.text).toContain(FORCE_CLOSE_METRICS_WARNING);
    expect((await row(incidentId))?.force_closed_at).toBeNull(); // nothing yet
    const button = reply.blocks[1].elements!.find((e) => e.action_id === FORCE_CLOSE_CONFIRM_ACTION)!;
    const payload = { type: "block_actions", user: { id: CLOSER }, channel: { id: channelId }, actions: [{ action_id: FORCE_CLOSE_CONFIRM_ACTION, value: button.value }] };
    ctx = createExecutionContext();
    await handleSlackInteractivity(
      await signedSlack("/slack/interactivity", new URLSearchParams({ payload: JSON.stringify(payload) }).toString()) as unknown as Request,
      E, ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await row(incidentId)).toMatchObject({ status: "resolved", force_close_reason: "accidental", force_close_note: "fat-fingered the declare" });
  });

  it("slash at a higher severity says to lower it first", async () => {
    const { channelId } = await declare("force close slash high", "sev1");
    const body = new URLSearchParams({ command: "/incident", text: "force-close accidental", user_id: CLOSER, channel_id: channelId, trigger_id: "t" }).toString();
    const ctx = createExecutionContext();
    const res = await handleSlackCommand(await signedSlack("/slack/commands", body) as unknown as Request, E, ctx);
    await waitOnExecutionContext(ctx);
    expect(((await res.json()) as { text: string }).text).toContain("lower its severity first");
  });

  it("card menu: the modal shows the warning (not for a drill); above the lowest severity it explains instead", async () => {
    expect(JSON.stringify(forceCloseModalView("INC-1", false))).toContain(FORCE_CLOSE_METRICS_WARNING);
    expect(JSON.stringify(forceCloseModalView("INC-1", true))).not.toContain(FORCE_CLOSE_METRICS_WARNING);
    const { incidentId, channelId } = await declare("force close card high", "sev2");
    await handleControlAction(E, CONTROL_FORCE_CLOSE_ACTION, incidentId, channelId, CLOSER, "trig");
    expect(slack.openedViews.length).toBe(0);
    expect(slack.ephemeral.some((m) => m.user === CLOSER && m.text.includes("lower its severity first"))).toBe(true);
    await env.DB.prepare("UPDATE incidents SET severity = 'sev3' WHERE id = ?").bind(incidentId).run();
    await handleControlAction(E, CONTROL_FORCE_CLOSE_ACTION, incidentId, channelId, CLOSER, "trig");
    expect(JSON.stringify(slack.openedViews.at(-1)?.view)).toContain("Force close");
  });

  it("web: 409 above the lowest severity, 200 at it", async () => {
    const { incidentId } = await declare("force close web", "sev2");
    const cookie = `${SESSION_COOKIE}=${await signSession(makeSession({ user_id: CLOSER, team_id: "T_E2E", name: "Closer" }), SIGNING)}`;
    const post = async () => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`https://x/api/incidents/${incidentId}/force-close`, {
        method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ reason: "accidental" }),
      }), E, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    const high = await post();
    expect(high.status).toBe(409);
    expect(await high.json()).toMatchObject({ error: "not_lowest_severity" });
    await env.DB.prepare("UPDATE incidents SET severity = 'sev3' WHERE id = ?").bind(incidentId).run();
    expect((await post()).status).toBe(200);
    expect((await row(incidentId))?.force_closed_by).toBe(`web:${CLOSER}`);
  });
});
