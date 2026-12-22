import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestAlert } from "../src/oncall/alerts";
import { promoteAlertToIncident } from "../src/oncall/escalation";
import { attachAlertToIncident } from "../src/oncall/attach";
import { __setNotifierSlackClient } from "../src/oncall/notifier";
import {
  __setIncidentClientOverrides,
  __resetIncidentClientOverrides,
} from "../src/incident";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";
import { declaredEntry } from "../src/postmortem/service";
import { loadIncidentView } from "../src/ui/statusPage";
import { D1Db } from "../src/status/d1";

const KEY = "test_bridge_alert";
const FALLBACK = "C_bridge_fallback";

async function clean() {
  await env.DB.prepare(
    "DELETE FROM oncall_escalations WHERE alert_id IN (SELECT id FROM oncall_alerts WHERE dedup_key LIKE 'test_bridge_%')",
  ).run();
  await env.DB.prepare(
    "DELETE FROM oncall_alerts WHERE dedup_key LIKE 'test_bridge_%'",
  ).run();
  // The promotion declares a real incident; clean its rows too (title-scoped).
  await env.DB.prepare(
    "DELETE FROM incident_channels WHERE incident_id IN (SELECT id FROM incidents WHERE name LIKE 'BR_%')",
  ).run();
  await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id IN (SELECT id FROM incidents WHERE name LIKE 'BR_%')").run();
  await env.DB.prepare("DELETE FROM incident_updates WHERE incident_id = 'inc_bridge_other'").run();
  await env.DB.prepare("DELETE FROM incidents WHERE name LIKE 'BR_%'").run();
}

describe("alert → incident bridge (slice 5)", () => {
  let fake: FakeSlackClient;

  beforeEach(async () => {
    await clean();
    (env as any).ONCALL_FALLBACK_CHANNEL = FALLBACK;
    fake = new FakeSlackClient(false);
    __setNotifierSlackClient(() => fake);
    __setIncidentClientOverrides({ slack: () => fake, summarizer: () => new FakeSummarizer() });
  });

  afterEach(async () => {
    __setNotifierSlackClient(undefined);
    __resetIncidentClientOverrides();
    delete (env as any).ONCALL_FALLBACK_CHANNEL;
    await clean();
  });

  it("promotes an alert: declares an incident, links it, posts a back-link into the paging channel", async () => {
    const out = await ingestAlert(env as any, { title: "BR_disk", dedup_key: KEY, severity: "sev1" });
    if (out.result !== "created") throw new Error("expected created");

    const res = await promoteAlertToIncident(env as any, out.alert.id);
    expect(res).not.toBeNull();
    const incidentId = res!.incidentId;

    // Alert is linked to the new incident.
    const linked = await env.DB.prepare("SELECT incident_id FROM oncall_alerts WHERE id = ?")
      .bind(out.alert.id).first<{ incident_id: string }>();
    expect(linked?.incident_id).toBe(incidentId);

    // A back-link was posted into the paging (fallback) channel, referencing the
    // incident channel via a <#...> mention.
    const notice = fake.posted.find((p) => p.channel === FALLBACK && p.text.includes("promoted to incident"));
    expect(notice).toBeTruthy();
    expect(notice!.text).toMatch(/<#C_/);
  });

  it("is idempotent: promoting an already-linked alert returns the same incident and posts nothing new", async () => {
    const out = await ingestAlert(env as any, { title: "BR_flap", dedup_key: KEY });
    if (out.result !== "created") throw new Error("expected created");

    const first = await promoteAlertToIncident(env as any, out.alert.id);
    const postsAfterFirst = fake.posted.length;
    const second = await promoteAlertToIncident(env as any, out.alert.id);

    expect(second?.incidentId).toBe(first?.incidentId);
    expect(fake.posted.length).toBe(postsAfterFirst); // no duplicate notice / channel
  });

  it("records who promoted it and what it opened as, so a later severity raise isn't read as the declare (#460)", async () => {
    const out = await ingestAlert(env as any, {
      title: "BR_partner",
      dedup_key: `${KEY}-declare`,
      severity: "sev3",
      route: "external",
      source: "partner",
    });
    if (out.result !== "created") throw new Error("expected created");
    const res = await promoteAlertToIncident(env as any, out.alert.id, "U_SUPPORT1");
    const incidentId = res!.incidentId;
    try {
      const row = await env.DB.prepare(
        "SELECT actor, detail FROM audit_log WHERE action = 'incident.declare' AND target_type = 'incident' AND target_id = ?",
      ).bind(incidentId).first<{ actor: string; detail: string }>();
      expect(row?.actor).toBe("slack:U_SUPPORT1");
      const detail = JSON.parse(row!.detail);
      expect(detail).toMatchObject({ severity: "sev3", routing_path: "external", via: "alert", alert_id: out.alert.id });

      // Raised to SEV1 later: the declare still reads SEV3, from the alert.
      await env.DB.prepare("UPDATE incidents SET severity = 'sev1' WHERE id = ?").bind(incidentId).run();
      const inc = await env.DB.prepare("SELECT * FROM incidents WHERE id = ?").bind(incidentId).first<any>();
      const entry = await declaredEntry(new D1Db(env.DB), inc);
      expect(entry.body).toContain("from an alert by <@U_SUPPORT1> as SEV3");
      const view = await loadIncidentView(env as any, incidentId);
      expect(view?.declared_severity).toBe("sev3");
      expect(view?.declared_by).toBe("slack:U_SUPPORT1");
    } finally {
      await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(incidentId).run();
    }
  });

  it("a web promotion is declared by the web user (#460)", async () => {
    const out = await ingestAlert(env as any, { title: "BR_webpromote", dedup_key: `${KEY}-web` });
    if (out.result !== "created") throw new Error("expected created");
    const res = await promoteAlertToIncident(env as any, out.alert.id, "web:U_ENGINEER");
    const row = await env.DB.prepare(
      "SELECT actor, source FROM audit_log WHERE action = 'incident.declare' AND target_id = ?",
    ).bind(res!.incidentId).first<{ actor: string; source: string }>();
    await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(res!.incidentId).run();
    expect(row).toEqual({ actor: "web:U_ENGINEER", source: "web" });
  });

  it("concurrent promotions of one alert open exactly one incident", async () => {
    const out = await ingestAlert(env as any, { title: "BR_race", dedup_key: `${KEY}-race` });
    if (out.result !== "created") throw new Error("expected created");
    const results = await Promise.all([
      promoteAlertToIncident(env as any, out.alert.id, "U_SUPPORT1"),
      promoteAlertToIncident(env as any, out.alert.id, "U_ENGINEER"),
    ]);
    const made = (await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents WHERE name = 'BR_race'").first<{ n: number }>())!.n;
    expect(made).toBe(1);
    expect(results[0]?.incidentId).toBeTruthy();
    expect(results[1]?.incidentId).toBe(results[0]?.incidentId);
  });

  it("a promotion that outlasts its claim never overwrites an attach that landed meanwhile (#432)", async () => {
    const out = await ingestAlert(env as any, { title: "BR_slowdeclare", dedup_key: `${KEY}-slow` });
    if (out.result !== "created") throw new Error("expected created");
    const other = "inc_bridge_other";
    await env.DB.prepare("INSERT INTO incidents (id, name, status, created_at) VALUES (?, 'BR_other', 'investigating', ?)")
      .bind(other, new Date().toISOString())
      .run();
    // While the declare is still creating its channel, the claim expires and
    // someone picks Add to open incident.
    const slow = new (class extends FakeSlackClient {
      async createChannel(name: string): Promise<string> {
        await env.DB.prepare("UPDATE oncall_alerts SET promote_claimed_at = ? WHERE id = ?")
          .bind(new Date(Date.now() - 10 * 60_000).toISOString(), out.alert.id)
          .run();
        const attached = await attachAlertToIncident(env as any, out.alert.id, other, "U_ENGINEER");
        expect(attached.result).toBe("attached");
        return super.createChannel(name);
      }
    })(false);
    __setIncidentClientOverrides({ slack: () => slow, summarizer: () => new FakeSummarizer() });

    const res = await promoteAlertToIncident(env as any, out.alert.id, "U_SUPPORT1");
    const row = await env.DB.prepare("SELECT incident_id, attached_by FROM oncall_alerts WHERE id = ?")
      .bind(out.alert.id)
      .first<{ incident_id: string; attached_by: string }>();
    expect(row).toEqual({ incident_id: other, attached_by: "U_ENGINEER" });
    expect(res?.incidentId).toBe(other);
  });

  it("re-takes an abandoned promotion claim", async () => {
    const out = await ingestAlert(env as any, { title: "BR_stale", dedup_key: `${KEY}-stale` });
    if (out.result !== "created") throw new Error("expected created");
    await env.DB.prepare("UPDATE oncall_alerts SET promote_claimed_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 10 * 60_000).toISOString(), out.alert.id).run();
    const res = await promoteAlertToIncident(env as any, out.alert.id, "U_SUPPORT1");
    expect(res?.incidentId).toBeTruthy();
  });

  it("returns null for an unknown alert id", async () => {
    const res = await promoteAlertToIncident(env as any, "alert_does_not_exist");
    expect(res).toBeNull();
  });
});
