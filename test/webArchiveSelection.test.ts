import { describe, expect, it } from "vitest";
import { archiveQuestion, selectedToArchive, shownIncidents } from "../web/src/lib/incidentList";
import type { Incident } from "../web/src/types";

const ME = "U_ME";
const inc = (id: string, over: Partial<Incident> = {}) =>
  ({ id, name: id, status: "resolved", severity: "sev3", routing_path: "internal", declared_by: "web:U_OTHER", roles: [], ...over }) as unknown as Incident;

const incidents = [
  inc("INC-1", { is_drill: 1 } as Partial<Incident>),
  inc("INC-2", { force_closed_at: "2026-12-30T00:00:00Z" } as Partial<Incident>),
  inc("INC-3", { force_closed_at: "2026-12-30T00:00:00Z", severity: "sev1", declared_by: `slack:${ME}` } as Partial<Incident>),
  inc("INC-4"),
];
const none = { severity: "", route: "", mine: false };
const ticked = new Set(["INC-1", "INC-2", "INC-3"]);
const toArchive = (filters: Partial<typeof none>, hidden = new Set<string>()) => {
  const shown = shownIncidents(incidents, { ...none, ...filters }, ME, hidden);
  return selectedToArchive(ticked, [...shown.resolved, ...shown.drills]);
};

describe("archiving from the Incidents list (#759)", () => {
  it("sends every ticked row when no filter is on", () => {
    expect(toArchive({}).sort()).toEqual(["INC-1", "INC-2", "INC-3"]);
  });

  it("leaves out ticked rows that a filter hides", () => {
    expect(toArchive({ mine: true })).toEqual(["INC-3"]);
    expect(toArchive({ severity: "sev1" })).toEqual(["INC-3"]);
    expect(toArchive({ severity: "sev2" })).toEqual([]);
    expect(toArchive({ route: "support" })).toEqual([]);
  });

  it("leaves out rows already archived, and ticked rows that can no longer be archived", () => {
    expect(toArchive({}, new Set(["INC-1"])).sort()).toEqual(["INC-2", "INC-3"]);
    expect(selectedToArchive(new Set(["INC-4"]), incidents)).toEqual([]);
  });

  it("names the incidents in the confirmation", () => {
    expect(archiveQuestion(["INC-1"])).toContain("Archive INC-1?");
    expect(archiveQuestion(["INC-1", "INC-2"])).toContain("Archive 2 incidents (INC-1, INC-2)?");
  });
});
