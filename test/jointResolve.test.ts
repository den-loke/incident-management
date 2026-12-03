import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import {
  __setJointResolveSlackClient,
  requestResolve,
  confirmResolve,
  getResolutionRequest,
} from "../src/incidents/jointResolve";
import { __setPostmortemSummarizer } from "../src/postmortem/service";
import { declareIncident, postIncidentUpdate } from "../src/incidents/commands";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { D1Db } from "../src/status/d1";
import { PostmortemStore } from "../src/postmortem/store";

async function channelOf(incidentId: string): Promise<string> {
  const row = await new D1Db(env.DB).get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return row?.channel ?? "";
}

describe("joint sign-off resolve", () => {
  beforeEach(() => {
    __setIncidentClientOverrides({
      slack: () => new FakeSlackClient(false),
      summarizer: () => new FakeSummarizer(),
    });
    __setJointResolveSlackClient(() => new FakeSlackClient(false));
    __setPostmortemSummarizer(() => new FakeSummarizer());
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setJointResolveSlackClient(undefined);
    __setPostmortemSummarizer(undefined);
    for (const t of ["incident_resolution_requests", "postmortem_action_items", "postmortems", "incident_roles", "incident_updates", "incidents", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  async function declare(name = "Joint resolve incident") {
    const { incidentId } = await declareIncident(env as any, name);
    return incidentId;
  }

  it("records a pending request and does not resolve yet", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG", "believed fixed");

    const pending = await getResolutionRequest(env as any, id);
    expect(pending?.requested_by).toBe("U_ENG");
    expect(pending?.note).toBe("believed fixed");

    const inc = await new D1Db(env.DB).get<{ status: string }>(
      "SELECT status FROM incidents WHERE id = ?",
      [id],
    );
    expect(inc?.status).not.toBe("resolved");
  });

  it("confirm by a different person resolves + auto-drafts the post-mortem", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG", "believed fixed");

    const outcome = await confirmResolve(env as any, id, "U_SUPPORT");
    expect(outcome.ok).toBe(true);

    const inc = await new D1Db(env.DB).get<{ status: string; resolved_at: string | null }>(
      "SELECT status, resolved_at FROM incidents WHERE id = ?",
      [id],
    );
    expect(inc?.status).toBe("resolved");
    expect(inc?.resolved_at).not.toBeNull();

    // Auto-draft ran on resolve.
    const pm = await new PostmortemStore(new D1Db(env.DB)).get(id);
    expect(pm?.status).toBe("draft");

    // The pending request is now confirmed (no longer open).
    expect(await getResolutionRequest(env as any, id)).toBeNull();
  });

  it("refuses confirm by the same person who requested", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG");
    expect(await confirmResolve(env as any, id, "U_ENG")).toEqual({
      ok: false,
      reason: "same_person",
    });
    const inc = await new D1Db(env.DB).get<{ status: string }>(
      "SELECT status FROM incidents WHERE id = ?",
      [id],
    );
    expect(inc?.status).not.toBe("resolved");
  });

  it("refuses confirm when there is no open request", async () => {
    const id = await declare();
    expect(await confirmResolve(env as any, id, "U_SUPPORT")).toEqual({
      ok: false,
      reason: "no_request",
    });
  });

  it("confirming swaps the request's button for who requested and confirmed", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare("Confirm updates request message");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U0ENGINEER", "rolled back");
    const reqMsg = slack.postedBlocks.find((b) => b.channel === ch);
    expect(JSON.stringify(reqMsg?.blocks)).toContain("confirm_resolve");

    expect(await confirmResolve(env as any, id, "U0SUPPORT")).toEqual({ ok: true });

    const upd = slack.updated.find((u) => u.channel === ch && u.ts === reqMsg!.ts);
    expect(upd).toBeTruthy();
    const blocks = JSON.stringify(upd!.blocks);
    expect(blocks).not.toContain("confirm_resolve");
    expect(blocks).toContain("confirmed by <@U0SUPPORT>");
    expect(blocks).toContain("Requested by <@U0ENGINEER>");
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("treats a web confirm by the Slack requester as the same person", async () => {
    const id = await declare("Cross-surface self confirm");
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U0ENGINEER");
    expect(await confirmResolve(env as any, id, "web:U0ENGINEER")).toEqual({
      ok: false,
      reason: "same_person",
    });
    await env.DB.prepare("DELETE FROM incident_suggestions WHERE incident_id = ?").bind(id).run();
  });

  it("concurrent confirms resolve exactly once", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG", "fixed");
    const outcomes = await Promise.all([
      confirmResolve(env as any, id, "U_SUP"),
      confirmResolve(env as any, id, "U_MGR"),
      confirmResolve(env as any, id, "web:U_SUP"),
    ]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    const resolvedRows = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM incident_updates WHERE incident_id = ? AND status = 'resolved'",
    ).bind(id).first<{ n: number }>();
    expect(resolvedRows!.n).toBe(1);
  });

  it("a resolved incident takes no new resolve request or update", async () => {
    const id = await declare();
    const ch = await channelOf(id);
    await requestResolve(env as any, id, ch, "U_ENG");
    expect((await confirmResolve(env as any, id, "U_SUP")).ok).toBe(true);

    expect(await requestResolve(env as any, id, ch, "U_ENG", "again")).toBeNull();
    expect(await getResolutionRequest(env as any, id)).toBeNull();

    expect(await postIncidentUpdate(env as any, id, "still broken", "investigating")).toBe(false);
    const inc = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first<{ status: string }>();
    expect(inc?.status).toBe("resolved");
  });

  it("a web request is shown as a mention of the person, not web:U…", async () => {
    const slack = new FakeSlackClient(false);
    __setJointResolveSlackClient(() => slack);
    const id = await declare();
    await requestResolve(env as any, id, await channelOf(id), "web:U0CPTK92RAL");
    const posted = JSON.stringify(slack.posted);
    expect(posted).toContain("<@U0CPTK92RAL>");
    expect(posted).not.toContain("web:U0CPTK92RAL");
  });
});
