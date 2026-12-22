import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePostmortemDraft, __setPostmortemSummarizer } from "../src/postmortem/service";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

// #388: the post-mortem input starts with the declare (time, severity, who),
// so the draft dates the incident from the declare, not the first message.
describe("post-mortem draft input includes the declare (#388)", () => {
  let summarizer: FakeSummarizer;
  const ids = ["inc_388_a", "inc_388_b", "inc_388_c"];
  beforeEach(() => {
    summarizer = new FakeSummarizer();
    __setPostmortemSummarizer(() => summarizer);
  });
  afterEach(async () => {
    __setPostmortemSummarizer(undefined);
    for (const id of ids) {
      await env.DB.prepare(
        "DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)",
      )
        .bind(id)
        .run();
      for (const t of ["postmortems", "incident_updates"]) {
        await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
      }
      await env.DB.prepare("DELETE FROM audit_log WHERE target_id = ?").bind(id).run();
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });

  async function seed(id: string, severity: string, route: string) {
    await env.DB.prepare(
      "INSERT INTO incidents (id, name, status, severity, routing_path, created_at, resolved_at, last_updated_at) VALUES (?, 'Cache down', 'resolved', ?, ?, '2026-12-10T18:11:13.000Z', '2026-12-10T18:20:00.000Z', '2026-12-10T18:20:00.000Z')",
    )
      .bind(id, severity, route)
      .run();
    // An update stamped at the very same moment as the declare, and a later one.
    await env.DB.prepare(
      "INSERT INTO incident_updates (id, incident_id, body, status, created_at) VALUES (?, ?, 'Looking into it', 'investigating', '2026-12-10T18:11:13.000Z'), (?, ?, 'Found it: cache node out of memory', 'identified', '2026-12-10T18:12:31.000Z')",
    )
      .bind(`${id}_u1`, id, `${id}_u2`, id)
      .run();
  }

  it("puts 'declared by … as SEV…' first, at the declare time, as declared", async () => {
    await seed("inc_388_a", "sev1", "internal"); // raised to SEV1 later
    await env.DB.prepare(
      "INSERT INTO audit_log (id, at, actor, action, target_type, target_id, detail, source) VALUES ('al_388_a', '2026-12-10T18:11:13.100Z', 'web:U_MGR', 'incident.declare', 'incident', 'inc_388_a', ?, 'web')",
    )
      .bind(JSON.stringify({ name: "Cache down", severity: "sev2", routing_path: null }))
      .run();

    await generatePostmortemDraft(env as any, "inc_388_a");
    const timeline = summarizer.postmortemCalls.at(-1)!.timeline;
    expect(timeline[0]).toEqual({
      body: "Incident declared by <@U_MGR> as SEV2 (Full response).",
      status: "declared",
      created_at: "2026-12-10T18:11:13.000Z",
    });
    expect(timeline.filter((t) => t.status === "declared")).toHaveLength(1);
    expect(timeline[1].body).toBe("Looking into it");
  });

  it("names a practice persona plainly", async () => {
    await seed("inc_388_c", "sev3", "support");
    await env.DB.prepare(
      "INSERT INTO audit_log (id, at, actor, action, target_type, target_id, detail, source) VALUES ('al_388_c', '2026-12-10T18:11:13.100Z', 'practice:manager', 'incident.declare', 'incident', 'inc_388_c', ?, 'system')",
    )
      .bind(JSON.stringify({ name: "Cache down", severity: "sev3", routing_path: "support" }))
      .run();
    await generatePostmortemDraft(env as any, "inc_388_c");
    expect(summarizer.postmortemCalls.at(-1)!.timeline[0].body).toBe(
      "Incident declared by the manager practice persona as SEV3 (Support-led · Minor).",
    );
  });

  it("falls back to the incident's own fields when the declare wasn't audited", async () => {
    await seed("inc_388_b", "sev3", "support");
    await generatePostmortemDraft(env as any, "inc_388_b");
    const timeline = summarizer.postmortemCalls.at(-1)!.timeline;
    expect(timeline[0]).toEqual({
      body: "Incident declared as SEV3 (Support-led · Minor).",
      status: "declared",
      created_at: "2026-12-10T18:11:13.000Z",
    });
  });
});
