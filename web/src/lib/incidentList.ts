import type { Incident } from "../types";

export interface IncidentFilters {
  severity: string;
  route: string;
  mine: boolean;
}

/** Declared by this person, or holding a role on it. */
function isMine(i: Incident, me: string): boolean {
  return i.declared_by?.replace(/^(web|slack|claude):/, "") === me || i.roles.some((r) => r.slack_user_id === me);
}

/** Closed and a drill or force closed: can be archived (#624). */
export function archivable(i: Incident): boolean {
  return i.status === "resolved" && !i.archived_at && (!!i.is_drill || !!i.force_closed_at);
}

/** The rows the Incidents page draws in each group. Drills are only listed when no filter is on. */
export function shownIncidents(
  incidents: Incident[],
  { severity, route, mine }: IncidentFilters,
  me: string,
  hidden: Set<string>,
): { active: Incident[]; resolved: Incident[]; drills: Incident[] } {
  const filtering = Boolean(severity || route || mine);
  const listed = incidents.filter((i) => !hidden.has(i.id));
  const real = listed.filter(
    (i) => !i.is_drill && (!severity || i.severity === severity) && (!route || i.routing_path === route) && (!mine || isMine(i, me)),
  );
  return {
    active: real.filter((i) => i.status !== "resolved"),
    resolved: real.filter((i) => i.status === "resolved"),
    drills: filtering ? [] : listed.filter((i) => i.is_drill),
  };
}

/** Ticked rows that are on screen with a tick box: the only ones "Archive selected" may send (#759). */
export function selectedToArchive(selected: Set<string>, shown: Incident[]): string[] {
  return shown.filter((i) => selected.has(i.id) && archivable(i)).map((i) => i.id);
}

/** The question asked before archiving. It names every incident that will be archived. */
export function archiveQuestion(ids: string[]): string {
  const what = ids.length === 1 ? ids[0] : `${ids.length} incidents (${ids.join(", ")})`;
  return `Archive ${what}? Their Slack channels are archived for everyone and they leave the lists. Nothing is deleted.`;
}
