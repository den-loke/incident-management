import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  maintenanceForIncident,
  loadIncidentMaintenance,
  type MaintenanceWindowRow,
} from "../src/maintenance/overlap";
import { dashboardBlocks, maintenanceLines, __setDashboardSlackClient } from "../src/incidents/dashboard";
import { buildIncidentContext, renderContext } from "../src/incidents/answerer";
import { declareIncident } from "../src/incidents/commands";
import { generatePostmortemDraft, __setPostmortemSummarizer } from "../src/postmortem/service";
import { loadIncidentView } from "../src/ui/statusPage";
import { __resetIncidentClientOverrides, __setIncidentClientOverrides } from "../src/incident";
import { __setRolesSlackClient } from "../src/roles/service";
import { __setControlsSlackClient } from "../src/incidents/controls";
import { __setStakeholderSlackClient } from "../src/stakeholders/service";
import { FakeSlackClient } from "../src/clients/fakeSlack";
import { FakeSummarizer } from "../src/clients/fakeOpenai";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const at = (mins: number) => new Date(NOW.getTime() + mins * 60_000).toISOString();

function win(over: Partial<MaintenanceWindowRow> = {}): MaintenanceWindowRow {
  return {
    id: "mw_1",
    title: "AU database migration",
    components: "[]",
    regions: "[]",
    starts_at: at(-30),
    ends_at: at(60),
    status: "active",
    ...over,
  };
}

describe("maintenanceForIncident (#286)", () => {
  const open = { created_at: at(-10), resolved_at: null };

  it("includes a window that is running while the incident is open", () => {
    const got = maintenanceForIncident([win()], open, NOW);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ id: "mw_1", in_progress: true });
  });

  it("includes a window that ended within the hour before the declare, as finished", () => {
    const got = maintenanceForIncident([win({ starts_at: at(-120), ends_at: at(-50), status: "completed" })], open, NOW);
    expect(got).toHaveLength(1);
    expect(got[0].in_progress).toBe(false);
  });

  it("leaves out a window that ended more than an hour before the declare", () => {
    expect(maintenanceForIncident([win({ starts_at: at(-300), ends_at: at(-71), status: "completed" })], open, NOW)).toEqual([]);
  });

  it("leaves out cancelled windows and ones that start after the incident ended", () => {
    expect(maintenanceForIncident([win({ status: "cancelled" })], open, NOW)).toEqual([]);
    const resolved = { created_at: at(-120), resolved_at: at(-90) };
    expect(maintenanceForIncident([win({ starts_at: at(-30) })], resolved, NOW)).toEqual([]);
    // Not started yet: nothing to show on an open incident either.
    expect(maintenanceForIncident([win({ starts_at: at(30), status: "scheduled" })], open, NOW)).toEqual([]);
  });

  it("narrows by region and component only when both sides name some", () => {
    const au = win({ regions: '["au"]', components: '["cmp_a"]' });
    expect(maintenanceForIncident([au], { ...open, regions: '["us"]' }, NOW)).toEqual([]);
    expect(maintenanceForIncident([au], { ...open, regions: '["au","us"]' }, NOW)).toHaveLength(1);
    expect(maintenanceForIncident([au], { ...open, regions: "[]" }, NOW)).toHaveLength(1);
    expect(maintenanceForIncident([au], { ...open, components: ["cmp_b"] }, NOW)).toEqual([]);
    expect(maintenanceForIncident([au], { ...open, components: ["cmp_a", "cmp_b"] }, NOW)).toHaveLength(1);
    // The answerer asks for everything, whatever the region.
    expect(maintenanceForIncident([au], { ...open, regions: '["us"]' }, NOW, { narrow: false })).toHaveLength(1);
  });

  it("returns nothing for an unreadable declare time or window", () => {
    expect(maintenanceForIncident([win()], { created_at: "nope" }, NOW)).toEqual([]);
    expect(maintenanceForIncident([win({ starts_at: "nope" })], open, NOW)).toEqual([]);
  });
});

describe("maintenance line on the pinned card (#286)", () => {
  const base = {
    incidentId: "INC-1",
    name: "AU apps are down",
    status: "investigating" as const,
    severity: "sev2" as const,
    routingPath: "internal" as const,
    holders: {},
  };

  it("shows nothing when no window overlaps", () => {
    expect(JSON.stringify(dashboardBlocks(base))).not.toContain("aintenance");
  });

  it("shows an in-progress window with a link, and a finished one as recent", () => {
    const lines = maintenanceLines(
      [
        { title: "AU <db> migration", starts_at: at(-30), ends_at: at(60), in_progress: true },
        { title: "Cache flush", starts_at: at(-120), ends_at: at(-50), in_progress: false },
      ],
      "https://example.test/",
    );
    expect(lines[0]).toContain("*Maintenance in progress:* <https://example.test/maintenance|AU &lt;db&gt; migration> (started <!date^");
    expect(lines[1]).toContain("*Recent maintenance:* <https://example.test/maintenance|Cache flush> (ended <!date^");
    const card = JSON.stringify(
      dashboardBlocks({ ...base, maintenance: [{ title: "AU db", starts_at: at(-30), ends_at: at(60), in_progress: true }] }),
    );
    expect(card).toContain("Maintenance in progress:");
  });

  it("caps the list", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ title: `w${i}`, starts_at: at(-30), ends_at: at(60), in_progress: true }));
    const lines = maintenanceLines(many);
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe("and 2 more maintenance windows");
  });
});

describe("maintenance context end to end (#286)", () => {
  const created: string[] = [];
  let fake: FakeSlackClient;
  let summarizer: FakeSummarizer;
  beforeEach(() => {
    fake = new FakeSlackClient(false);
    summarizer = new FakeSummarizer();
    __setIncidentClientOverrides({ slack: () => fake, summarizer: () => summarizer });
    __setDashboardSlackClient(() => fake);
    __setRolesSlackClient(() => fake);
    __setControlsSlackClient(() => fake);
    __setStakeholderSlackClient(() => fake);
    __setPostmortemSummarizer(() => summarizer);
  });
  afterEach(async () => {
    __resetIncidentClientOverrides();
    __setDashboardSlackClient(undefined);
    __setRolesSlackClient(undefined);
    __setControlsSlackClient(undefined);
    __setStakeholderSlackClient(undefined);
    __setPostmortemSummarizer(undefined);
    await env.DB.prepare("DELETE FROM maintenance_windows WHERE id LIKE 'mw_286_%'").run();
    for (const id of created.splice(0)) {
      await env.DB.prepare(
        "DELETE FROM postmortem_action_items WHERE postmortem_id IN (SELECT id FROM postmortems WHERE incident_id = ?)",
      )
        .bind(id)
        .run();
      for (const t of ["postmortems", "incident_messages", "incident_updates", "incident_roles", "incident_channels"]) {
        await env.DB.prepare(`DELETE FROM ${t} WHERE incident_id = ?`).bind(id).run();
      }
      await env.DB.prepare("DELETE FROM incidents WHERE id = ?").bind(id).run();
    }
  });

  const iso = (mins: number) => new Date(Date.now() + mins * 60_000).toISOString();
  async function seedWindow(id: string, title: string, status: string, startMins: number, endMins: number) {
    await env.DB.prepare(
      "INSERT INTO maintenance_windows (id, title, body, components, regions, starts_at, ends_at, status) VALUES (?, ?, NULL, '[]', '[]', ?, ?, ?)",
    )
      .bind(id, title, iso(startMins), iso(endMins), status)
      .run();
  }

  it("the card posted at declare, the web view, the answerer and the draft all know about the window", async () => {
    await seedWindow("mw_286_a", "AU database migration", "active", -30, 60);
    await seedWindow("mw_286_b", "Cancelled work", "cancelled", -30, 60);
    const { incidentId } = await declareIncident(env as any, "AU apps are down");
    created.push(incidentId);

    const windows = await loadIncidentMaintenance(env as any, { created_at: iso(0) });
    expect(windows.map((w) => w.id)).toEqual(["mw_286_a"]);

    // Pinned card, as posted at declare.
    const posted = JSON.stringify(fake.postedBlocks);
    expect(posted).toContain("Maintenance in progress:");
    expect(posted).toContain("AU database migration");
    expect(posted).not.toContain("Cancelled work");

    // Web incident view.
    const view = await loadIncidentView(env as any, incidentId);
    expect(view?.maintenance).toHaveLength(1);
    expect(view?.maintenance[0]).toMatchObject({ title: "AU database migration", in_progress: true });

    // Answerer context.
    const ctx = await buildIncidentContext(env as any, incidentId);
    const text = renderContext(ctx!);
    expect(text).toContain('"AU database migration": IN PROGRESS now');
    expect(text).toContain("regions: All regions");

    // Post-mortem draft input.
    await generatePostmortemDraft(env as any, incidentId);
    const timeline = summarizer.postmortemCalls.at(-1)!.timeline;
    expect(timeline.some((t) => t.status === "maintenance" && t.body.includes('"AU database migration" started'))).toBe(true);
    expect(timeline.some((t) => t.body.includes("ended."))).toBe(false);
  });

  it("says so when there is no maintenance", async () => {
    const { incidentId } = await declareIncident(env as any, "No maintenance here");
    created.push(incidentId);
    const ctx = await buildIncidentContext(env as any, incidentId);
    expect(ctx?.maintenance).toEqual([]);
    expect(renderContext(ctx!)).toContain("(none during this incident or in the hour before it was declared)");
    expect((await loadIncidentView(env as any, incidentId))?.maintenance).toEqual([]);
  });
});
