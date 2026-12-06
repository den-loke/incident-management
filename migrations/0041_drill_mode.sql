-- Drill mode (#317): drills use their own teams, so a practice run never
-- invites, pages or names the real ones.
--
-- drill_team_members holds the three drill teams. They are always app-managed
-- (no Slack group): people opt in to being part of drills, including a page at
-- night. The order of Drill Engineering is the order drill pages take turns in;
-- `phone` is the number a drill page texts and rings (falls back to the
-- person's number on the real on-call roster when empty).
CREATE TABLE IF NOT EXISTS drill_team_members (
  team_key      TEXT NOT NULL CHECK (team_key IN ('engineering', 'support', 'stakeholders')),
  slack_user_id TEXT NOT NULL,
  phone         TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (team_key, slack_user_id)
);

-- A drill page is an alert like any other, flagged so the escalation ladder
-- pages the drill on-call instead of the real rotation.
ALTER TABLE oncall_alerts ADD COLUMN is_drill INTEGER NOT NULL DEFAULT 0;
