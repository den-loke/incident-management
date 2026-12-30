/// <reference types="@cloudflare/workers-types" />
// Affected components for incidents (#231). An incident may mark which of the
// status-page components it affects; while it is open (and not a drill)
// those components read as degraded on the Status page. Computed at read time,
// so resolving the incident restores whatever state the component already had
// (including an active maintenance window), and an incident always wins over
// maintenance while it is open.

import type { Env } from "../env";
import { changeByLabel, changeByPlainLabel, escapeMrkdwn, type ChangeBy } from "../slack/escape";
import { D1Db } from "../status/d1";
import { changeIncidentField, type FieldOutcome } from "./store";
import type { Component } from "../status/types";

/** Component ids as stored: JSON array of strings; anything else reads as none. */
export function readComponentIds(stored: string | null | undefined): string[] {
  if (!stored) return [];
  try {
    const v = JSON.parse(stored);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Keep only ids of components people can pick (not archived, #465),
 * de-duplicated, in the components' own order. Throws on unknown or archived
 * ids when `strict`.
 */
export async function parseComponentIds(env: Env, v: unknown, strict = false): Promise<string[]> {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error("components must be a list of component ids");
  const want = new Set(v as string[]);
  const all = await new D1Db(env.DB).all<{ id: string; name: string }>(
    "SELECT id, name FROM components WHERE archived_at IS NULL ORDER BY position, name",
  );
  const known = new Set(all.map((c) => c.id));
  if (strict) {
    const bad = [...want].filter((id) => !known.has(id));
    if (bad.length) {
      // Name what can be picked (#740), like set_regions does, so an agent need not guess ids.
      const allowed = all.map((c) => `${c.id} = ${c.name}`).join(", ") || "none";
      throw new Error(`unknown component: ${bad.join(", ")}. Use component ids: ${allowed}`);
    }
  }
  return all.map((c) => c.id).filter((id) => want.has(id));
}

/**
 * Set an open incident's affected components and note it on the timeline.
 * A compare-and-swap (#416): the timeline entry, card refresh and channel
 * notice happen only when this change actually landed. Returns "resolved" for
 * a resolved incident, "not_found" for an unknown one, "unchanged" when the
 * incident already has exactly those components.
 */
export async function setIncidentComponents(
  env: Env,
  incidentId: string,
  componentIds: string[],
  /**
   * Name of the MCP agent making the change (#304). An agent's change is named
   * on the timeline and announced in the channel, since nobody there asked for
   * it; a person's change from the web keeps the quiet card refresh.
   */
  agent?: ChangeBy,
): Promise<FieldOutcome> {
  const db = new D1Db(env.DB);
  const names = await db.all<{ id: string; name: string }>("SELECT id, name FROM components ORDER BY position, name");
  const labelOf = (ids: string[]) =>
    ids.length ? ids.map((id) => names.find((n) => n.id === id)?.name ?? id).join(", ") : "none";
  const label = labelOf(componentIds);
  const change = await changeIncidentField(
    env,
    incidentId,
    "components",
    JSON.stringify(componentIds),
    () => `Affected components set to ${label}${agent ? ` by ${changeByPlainLabel(agent)}` : ""}.`,
    (stored) => readComponentIds(stored).join(",") === componentIds.join(","),
  );
  if (change.outcome !== "changed") return change.outcome;
  const before = readComponentIds(change.before);

  await refreshCardQuietly(env, incidentId);
  if (agent) {
    try {
      const { announceInChannel } = await import("./dashboard");
      await announceInChannel(
        env,
        incidentId,
        `:jigsaw: Affected components changed from *${escapeMrkdwn(labelOf(before))}* to *${escapeMrkdwn(label)}* by ${changeByLabel(agent)}.`,
      );
    } catch {
      /* non-fatal */
    }
  }
  return "changed";
}

export interface ComponentWithIncident extends Component {
  /** The open incident pulling this component down, when there is one. */
  incident?: { id: string; name: string };
}

/**
 * Overlay open, non-drill incidents onto the stored component states. When
 * several incidents mark one component the earliest-declared is linked.
 */
export async function overlayIncidents(env: Env, components: Component[]): Promise<ComponentWithIncident[]> {
  const open = await new D1Db(env.DB).all<{ id: string; name: string; components: string }>(
    `SELECT id, name, components FROM incidents
     WHERE is_drill = 0 AND status != 'resolved' AND components != '[]'
     ORDER BY created_at`,
  );
  if (open.length === 0) return components;
  const byComponent = new Map<string, { id: string; name: string }>();
  for (const inc of open) {
    for (const cid of readComponentIds(inc.components)) {
      if (!byComponent.has(cid)) byComponent.set(cid, { id: inc.id, name: inc.name });
    }
  }
  return components.map((c) => {
    const inc = byComponent.get(c.id);
    return inc ? { ...c, status: "degraded_performance" as const, incident: inc } : c;
  });
}

/** Keep the pinned Slack card in step with the components; never fails the caller. */
export async function refreshCardQuietly(env: Env, incidentId: string): Promise<void> {
  try {
    const { refreshDashboard } = await import("./dashboard");
    await refreshDashboard(env, incidentId);
  } catch {
    /* cosmetic */
  }
}
