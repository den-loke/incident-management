/// <reference types="@cloudflare/workers-types" />
// Drill vs real, decided in one place for everything that reaches outside the
// incident: other systems (Statuspage, Jira) and real people (who is on call).
// A drill must never page, name or publish to the real world (#317), so the
// code that does those things asks here instead of checking `is_drill` itself.
// test/architecture.test.ts keeps it that way.
//
// Unknown (the incident can't be read) is treated as the safe answer: it
// reaches no outside system and names nobody as on call. Guessing "real" for a
// drill would page a real engineer; guessing "drill" for a real incident would
// send them to the practice rotation.
//
// Read-only filters that keep drills out of reports, history and the status
// page stay in their SQL (`is_drill = 0`): they decide what is shown, not what
// is sent.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { Responder } from "../oncall/rotation";

export type IncidentKind = "real" | "drill";

/** Whether the incident is a drill; null when it can't be read. */
export async function incidentKind(env: Env, incidentId: string): Promise<IncidentKind | null> {
  try {
    const row = await new D1Db(env.DB).get<{ is_drill: number | null }>("SELECT is_drill FROM incidents WHERE id = ?", [incidentId]);
    if (!row) return null;
    return row.is_drill === 1 ? "drill" : "real";
  } catch {
    return null;
  }
}

/** Outside systems an incident can reach. */
export type OutsideSystem = "statuspage" | "jira";

/**
 * May an incident of this kind reach `system`? Real incidents may. Drills never
 * reach Jira, and reach Statuspage only when STATUSPAGE_API_BASE points the
 * sink at a stand-in (the test env's mock), so the prompt can be practised.
 * Unknown never reaches anything.
 */
export function mayReach(env: Pick<Env, "STATUSPAGE_API_BASE">, kind: IncidentKind | null, system: OutsideSystem): boolean {
  if (kind === "real") return true;
  if (kind === "drill") return system === "statuspage" && !!env.STATUSPAGE_API_BASE;
  return false;
}

/**
 * Who is on call for this incident: the drill on-call for a drill, the real
 * rotation otherwise. `notThis` skips a person (e.g. the one not answering) for
 * the next in line. null when nobody can be named, including when the incident
 * can't be read: never falls back to the real rotation for a drill.
 */
export async function onCallFor(
  env: Env,
  incidentId: string,
  opts: { notThis?: string; at?: Date } = {},
): Promise<Responder | null> {
  const kind = await incidentKind(env, incidentId);
  if (!kind) return null;
  try {
    if (kind === "drill") {
      const { drillOnCall, drillTurn } = await import("../teams/drill");
      const turn = await drillTurn(env);
      const first = await drillOnCall(env, turn);
      return first && first.id === opts.notThis ? drillOnCall(env, turn, 1) : first;
    }
    const { whoIsOnCall, nextResponder } = await import("../oncall/rotation");
    const first = await whoIsOnCall(env, opts.at ?? new Date());
    return first && first.id === opts.notThis ? nextResponder(env, first.id) : first;
  } catch {
    return null;
  }
}
