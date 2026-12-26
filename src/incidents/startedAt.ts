// When the problem really began (#606): an optional time, which can be before
// the incident was raised. The raised time (created_at) never changes.
// Time to detect = started_at → created_at, only when started_at is set.
// Set from Slack (/incident started), the web page and MCP (set_started_at).
// Adding a fact dated before the raise doesn't change it by itself.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import { setStartedAt } from "./store";
import { parseTimeStrict } from "./facts";

/** How far before the raise the start may be set. */
const MAX_BEFORE_RAISE_MS = 30 * 24 * 60 * 60 * 1000;

export type StartedAtResult =
  | { ok: true; startedAt: string | null; previous: string | null; changed: boolean }
  | { ok: false; error: "not_found" | "invalid_time" | "after_raise" | "too_early"; message: string };

/**
 * Set (an ISO time) or clear (null) when the problem started. It must be at or
 * before the raise and at most 30 days before it. Open or resolved incidents.
 */
export async function setIncidentStartedAt(
  env: Env,
  incidentId: string,
  input: string | null,
  actor: string,
): Promise<StartedAtResult> {
  const inc = await new D1Db(env.DB).get<{ created_at: string; started_at: string | null }>(
    "SELECT created_at, started_at FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!inc) return { ok: false, error: "not_found", message: `No incident ${incidentId}.` };
  if (input === null) {
    // Clearing an empty time changes nothing: no write, no audit (#669).
    if (!inc.started_at) return { ok: true, startedAt: null, previous: null, changed: false };
    await setStartedAt(env, incidentId, null, null);
    return { ok: true, startedAt: null, previous: inc.started_at, changed: true };
  }
  const t = parseTimeStrict(input);
  if (!Number.isFinite(t)) return { ok: false, error: "invalid_time", message: "The time couldn't be read." };
  const raised = Date.parse(inc.created_at);
  if (t > raised) {
    return { ok: false, error: "after_raise", message: "The start must be at or before when the incident was raised. Use a timeline fact for later events." };
  }
  if (t < raised - MAX_BEFORE_RAISE_MS) {
    return { ok: false, error: "too_early", message: "The start can be at most 30 days before the incident was raised." };
  }
  const iso = new Date(t).toISOString();
  // The same time again keeps the first person's credit and writes nothing (#669).
  if (inc.started_at && Date.parse(inc.started_at) === t) {
    return { ok: true, startedAt: inc.started_at, previous: inc.started_at, changed: false };
  }
  await setStartedAt(env, incidentId, iso, actor);
  return { ok: true, startedAt: iso, previous: inc.started_at, changed: true };
}
