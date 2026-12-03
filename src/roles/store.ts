import type { Db } from "../status/sink";
import type { IncidentRole, RoleAssignment } from "./types";

/**
 * Incident role persistence over the Db port. Claiming a role is an upsert on
 * (incident_id, role), so a role always has at most one holder and claiming
 * transfers it. Unit-testable against real test D1.
 */
export class RoleStore {
  constructor(private readonly db: Db) {}

  /**
   * Claim (or transfer) a role to a Slack user and report who held it before.
   * Compare-and-swap: the write only lands if the holder is still the one we
   * read, so two people taking a role at once can't both report "took over
   * from X" while one silently overwrites the other. On a lost race, re-read.
   * `changed` is false when the user already held the role (a repeat click).
   */
  async assign(
    incidentId: string,
    role: IncidentRole,
    slackUserId: string,
  ): Promise<{ assignment: RoleAssignment; previous: string | null; changed: boolean }> {
    for (let attempt = 0; ; attempt++) {
      const cur = await this.db.get<{ slack_user_id: string }>(
        "SELECT slack_user_id FROM incident_roles WHERE incident_id = ? AND role = ?",
        [incidentId, role],
      );
      const previous = cur?.slack_user_id ?? null;
      const assigned_at = new Date().toISOString();
      const assignment = { incident_id: incidentId, role, slack_user_id: slackUserId, assigned_at };
      if (previous === slackUserId) {
        return { assignment, previous, changed: false };
      }
      const won = previous === null
        ? await this.db.get(
            `INSERT INTO incident_roles (incident_id, role, slack_user_id, assigned_at)
               VALUES (?, ?, ?, ?)
             ON CONFLICT(incident_id, role) DO NOTHING
             RETURNING role`,
            [incidentId, role, slackUserId, assigned_at],
          )
        : await this.db.get(
            `UPDATE incident_roles SET slack_user_id = ?, assigned_at = ?
              WHERE incident_id = ? AND role = ? AND slack_user_id = ?
             RETURNING role`,
            [slackUserId, assigned_at, incidentId, role, previous],
          );
      if (won) return { assignment, previous, changed: true };
      if (attempt >= 4) {
        // Pathological contention: fall back to a plain upsert so the claim
        // still lands; report the last holder we saw.
        await this.claim(incidentId, role, slackUserId);
        return { assignment, previous, changed: true };
      }
    }
  }

  /** Claim (or transfer) a role to a Slack user. Returns the assignment. */
  async claim(
    incidentId: string,
    role: IncidentRole,
    slackUserId: string,
  ): Promise<RoleAssignment> {
    const assigned_at = new Date().toISOString();
    await this.db.run(
      `INSERT INTO incident_roles (incident_id, role, slack_user_id, assigned_at)
         VALUES (?, ?, ?, ?)
       ON CONFLICT(incident_id, role)
         DO UPDATE SET slack_user_id = excluded.slack_user_id,
                       assigned_at   = excluded.assigned_at`,
      [incidentId, role, slackUserId, assigned_at],
    );
    return { incident_id: incidentId, role, slack_user_id: slackUserId, assigned_at };
  }

  /** All role holders for an incident. */
  async list(incidentId: string): Promise<RoleAssignment[]> {
    return this.db.all<RoleAssignment>(
      "SELECT * FROM incident_roles WHERE incident_id = ? ORDER BY role",
      [incidentId],
    );
  }
}
