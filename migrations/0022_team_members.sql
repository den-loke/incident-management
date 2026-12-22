-- App-managed response-team membership: the FALLBACK used only when a team's
-- Slack user group is unset, deleted or deactivated (Slack's free plan turns
-- user groups off). When the linked group can be read, Slack stays the source
-- of truth and this table is ignored. Stakeholders fall back to the existing
-- Home-tab opt-in list (incident_stakeholders), so only engineering/support
-- live here. See src/teams/service.ts.
CREATE TABLE IF NOT EXISTS team_members (
  team_key      TEXT NOT NULL CHECK (team_key IN ('engineering', 'support')),
  slack_user_id TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (team_key, slack_user_id)
);
