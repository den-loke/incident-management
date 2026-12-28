import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { D1Db } from "../src/status/d1";
import { declareIncident } from "./declareHelper";
import {
  __setControlsSlackClient,
  handleControlAction,
  submitControlModal,
  controlsBlocks,
  CONTROL_UPDATE_ACTION,
  CONTROL_STATUS_ACTION,
  CONTROL_ESCALATE_ACTION,
  CONTROL_SEVERITY_ACTION,
  CONTROL_RESOLVE_ACTION,
  UPDATE_MODAL_CALLBACK,
  STATUS_MODAL_CALLBACK,
  ESCALATE_MODAL_CALLBACK,
  SEVERITY_MODAL_CALLBACK,
  statusModalView,
} from "../src/incidents/controls";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setDashboardSlackClient } from "../src/incidents/dashboard";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { RESOLVE_CARD_FAILED_TEXT, __setJointResolveSlackClient } from "../src/incidents/jointResolve";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

function wire(fake: FakeSlackClient) {
  __setControlsSlackClient(() => fake);
  __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
  __setRolesSlackClient(() => fake);
  __setStakeholderSlackClient(() => fake);
  __setJointResolveSlackClient(() => fake);
  __setDashboardSlackClient(() => fake);
}
function unwire() {
  __setControlsSlackClient(undefined);
  __resetIncidentClientOverrides();
  __setRolesSlackClient(undefined);
  __setStakeholderSlackClient(undefined);
  __setJointResolveSlackClient(undefined);
  __setDashboardSlackClient(undefined);
}

async function updates(incidentId: string) {
  return new D1Db(env.DB).all<{ body: string; status: string }>(
    "SELECT body, status FROM incident_updates WHERE incident_id = ? ORDER BY created_at",
    [incidentId],
  );
}
function submission(callbackId: string, incidentId: string, values: Record<string, Record<string, unknown>>) {
  return {
    user: { id: "U_ACTOR" },
    view: { callback_id: callbackId, private_metadata: incidentId, state: { values } },
  } as unknown as Parameters<typeof submitControlModal>[1];
}

describe("incident controls panel", () => {
  let fake: FakeSlackClient;
  beforeEach(() => {
    fake = new FakeSlackClient(false);
    wire(fake);
  });
  afterEach(async () => {
    unwire();
    for (const t of ["incident_resolution_requests", "incident_updates", "incident_roles", "incidents", "incident_channels"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  it("declare posts a pinned incident dashboard to the channel", async () => {
    const { channelId } = await declareIncident(env as any, "CTL Checkout down");
    // The dashboard is one pinned Block Kit message (header with the incident id).
    const dash = fake.postedBlocks.find(
      (b) => b.channel === channelId && b.text.includes("CTL Checkout down"),
    );
    expect(dash).toBeTruthy();
    expect(fake.pinned.some((p) => p.channel === channelId && p.ts === dash!.ts)).toBe(true);
    // The controls block still exposes five action buttons.
    const blocks = controlsBlocks() as any[];
    const actions = blocks.find((b) => b.type === "actions");
    expect(actions.elements).toHaveLength(5);
  });

  it("update/status/escalate/severity buttons open the matching modal", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "CTL modal open");
    fake.openedViews.length = 0;

    for (const [action] of [
      [CONTROL_UPDATE_ACTION, UPDATE_MODAL_CALLBACK],
      [CONTROL_STATUS_ACTION, STATUS_MODAL_CALLBACK],
      [CONTROL_ESCALATE_ACTION, ESCALATE_MODAL_CALLBACK],
      [CONTROL_SEVERITY_ACTION, SEVERITY_MODAL_CALLBACK],
    ] as const) {
      const handled = await handleControlAction(env as any, action, incidentId, channelId, "U_ACTOR", "T_TRIG");
      expect(handled).toBe(true);
    }
    const callbacks = fake.openedViews.map((v) => (v.view as any).callback_id);
    expect(callbacks).toEqual([
      UPDATE_MODAL_CALLBACK,
      STATUS_MODAL_CALLBACK,
      ESCALATE_MODAL_CALLBACK,
      SEVERITY_MODAL_CALLBACK,
    ]);
    // Each modal carries the incident id in private_metadata.
    expect((fake.openedViews[0].view as any).private_metadata).toBe(incidentId);
  });

  it("Request resolve button records a resolution request (joint sign-off)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "CTL resolve");
    await handleControlAction(env as any, CONTROL_RESOLVE_ACTION, incidentId, channelId, "U_REQ", "T_TRIG");
    const req = await new D1Db(env.DB).get<{ requested_by: string }>(
      "SELECT requested_by FROM incident_resolution_requests WHERE incident_id = ?",
      [incidentId],
    );
    expect(req?.requested_by).toBe("U_REQ");
  });

  it("Request resolve button tells the requester when the confirm card can't be posted (#580)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "CTL resolve no card");
    const slack = new FakeSlackClient(false);
    slack.postBlocks = async () => {
      throw new Error("not_in_channel");
    };
    __setJointResolveSlackClient(() => slack);
    try {
      await handleControlAction(env as any, CONTROL_RESOLVE_ACTION, incidentId, channelId, "U_REQ", "T_TRIG");
    } finally {
      __setJointResolveSlackClient(undefined);
    }
    expect(slack.ephemeral).toEqual([expect.objectContaining({ channel: channelId, user: "U_REQ", text: RESOLVE_CARD_FAILED_TEXT })]);
  });

  it("update modal submission posts an update", async () => {
    const { incidentId } = await declareIncident(env as any, "CTL update");
    const handled = await submitControlModal(
      env as any,
      submission(UPDATE_MODAL_CALLBACK, incidentId, {
        u_body_b: { u_body_a: { value: "rolled back deploy" } },
      }),
    );
    expect(handled).toBe(true);
    expect((await updates(incidentId)).some((u) => u.body.includes("rolled back deploy"))).toBe(true);
  });

  it("update modal defuses live mentions and hidden link labels (#716)", async () => {
    const { incidentId } = await declareIncident(env as any, "CTL defuse update");
    await submitControlModal(
      env as any,
      submission(UPDATE_MODAL_CALLBACK, incidentId, {
        u_body_b: { u_body_a: { value: "<https://example.com/evil|https://status.example.org> cc <@U0EVIL1234> <!channel>" } },
      }),
    );
    const body = (await updates(incidentId)).map((u) => u.body).join("\n");
    expect(body).toContain("https://example.com/evil");
    expect(body).not.toContain("<@U0EVIL1234>");
    expect(body).not.toContain("<!channel>");
    expect(body).not.toContain("|https://status.example.org>");
  });

  it("status modal note defuses live mentions and hidden link labels (#716)", async () => {
    const { incidentId } = await declareIncident(env as any, "CTL defuse status");
    await submitControlModal(
      env as any,
      submission(STATUS_MODAL_CALLBACK, incidentId, {
        s_sel_b: { s_sel_a: { selected_option: { value: "identified" } } },
        s_note_b: { s_note_a: { value: "<https://example.com/evil|https://status.example.org> cc <@U0EVIL1234>" } },
      }),
    );
    const advancing = (await updates(incidentId)).find((u) => u.status === "identified");
    expect(advancing!.body).toContain("https://example.com/evil");
    expect(advancing!.body).not.toContain("<@U0EVIL1234>");
    expect(advancing!.body).not.toContain("|https://status.example.org>");
  });

  it("status modal shows the statuses as radio buttons, none preselected (#584)", () => {
    const view = statusModalView("INC-1") as { blocks: any[] };
    const input = view.blocks.find((b) => b.block_id === "s_sel_b");
    expect(input.element.type).toBe("radio_buttons");
    expect(input.element.options.map((o: any) => o.value)).toEqual(["investigating", "identified", "monitoring"]);
    // Required and nothing picked: no accidental no-change update.
    expect(input.element.initial_option).toBeUndefined();
    expect(input.optional).toBeUndefined();
  });

  it("status modal submission advances the lifecycle with the note", async () => {
    const { incidentId } = await declareIncident(env as any, "CTL status");
    await submitControlModal(
      env as any,
      submission(STATUS_MODAL_CALLBACK, incidentId, {
        s_sel_b: { s_sel_a: { selected_option: { value: "identified" } } },
        s_note_b: { s_note_a: { value: "found the cause" } },
      }),
    );
    const advancing = (await updates(incidentId)).find((u) => u.status === "identified");
    expect(advancing).toBeTruthy();
    expect(advancing!.body).toContain("found the cause");
  });

  it("severity modal submission changes the incident severity", async () => {
    const { incidentId } = await declareIncident(env as any, "CTL severity");
    await submitControlModal(
      env as any,
      submission(SEVERITY_MODAL_CALLBACK, incidentId, {
        v_sel_b: { v_sel_a: { selected_option: { value: "sev1" } } },
      }),
    );
    const inc = await new D1Db(env.DB).get<{ severity: string }>(
      "SELECT severity FROM incidents WHERE id = ?",
      [incidentId],
    );
    expect(inc?.severity).toBe("sev1");
  });

  it("severity modal submitted with the current severity writes no audit entry (#656)", async () => {
    const { incidentId } = await declareIncident(env as any, "CTL severity noop");
    const sub = () =>
      submission(SEVERITY_MODAL_CALLBACK, incidentId, {
        v_sel_b: { v_sel_a: { selected_option: { value: "sev1" } } },
      });
    const count = async () =>
      (await new D1Db(env.DB).get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'incident.severity.set' AND target_id = ?",
        [incidentId],
      ))!.n;
    await submitControlModal(env as any, sub());
    expect(await count()).toBe(1);
    await submitControlModal(env as any, sub());
    expect(await count()).toBe(1);
  });

  it("a severity change is announced in the channel, naming who changed it", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "CTL severity notice");
    const { setSeverity } = await import("../src/incidents/severity");
    fake.posted.length = 0;
    await setSeverity(env as any, incidentId, "sev1", "U0ACTOR1");
    const notices = fake.posted.filter((p) => p.channel === channelId && /Severity changed/.test(p.text));
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain("to *SEV1");
    expect(notices[0].text).toContain("<@U0ACTOR1>");

    // Setting the same severity again says nothing.
    fake.posted.length = 0;
    await setSeverity(env as any, incidentId, "sev1", "U0ACTOR1");
    expect(fake.posted.filter((p) => /Severity changed/.test(p.text))).toHaveLength(0);
  });

  it("escalate modal submission DMs the target and notes in-channel", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "CTL escalate");
    fake.posted.length = 0;
    await submitControlModal(
      env as any,
      submission(ESCALATE_MODAL_CALLBACK, incidentId, {
        e_user_b: { e_user_a: { selected_user: "U_DEV" } },
        e_msg_b: { e_msg_a: { value: "need eyes" } },
      }),
    );
    expect(fake.posted.some((p) => p.channel === "U_DEV" && p.text.includes("need eyes"))).toBe(true);
    expect(fake.posted.some((p) => p.channel === channelId && p.text.includes("<@U_DEV>"))).toBe(true);
  });

  it("escalate modal submitted after the resolve pages nobody and tells the sender (#540)", async () => {
    const { incidentId, channelId } = await declareIncident(env as any, "CTL escalate resolved");
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(incidentId).run();
    fake.posted.length = 0;
    const handled = await submitControlModal(
      env as any,
      submission(ESCALATE_MODAL_CALLBACK, incidentId, { e_user_b: { e_user_a: { selected_user: "U_DEV" } } }),
    );
    expect(handled).toBe(true);
    expect(fake.posted).toEqual([]);
    expect(fake.ephemeral.some((e) => e.channel === channelId && e.user === "U_ACTOR" && e.text.includes("already resolved"))).toBe(true);
  });

  it("submitControlModal ignores a foreign callback_id", async () => {
    const handled = await submitControlModal(
      env as any,
      submission("some_other_modal", "INC-999", {}),
    );
    expect(handled).toBe(false);
  });
});
