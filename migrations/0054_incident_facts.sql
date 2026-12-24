-- Timeline facts (#600): a short, timestamped note of something that happened,
-- added to an incident's timeline from Slack, the web or an MCP tool. Its own
-- time (occurred_at) can be before the incident was declared ("servers started
-- crashing at 03:00, logged at 06:00"). Separate from incident_updates: a fact
-- changes no status, isn't the latest stakeholder update, resets no reminder
-- and posts nothing in the channel.
CREATE TABLE IF NOT EXISTS incident_facts (
  id          TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,   -- when it happened (ISO, UTC)
  body        TEXT NOT NULL,
  added_by    TEXT NOT NULL,   -- audit-style actor: slack:U…, web:U…, claude:U…, mcp:<agent>
  added_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_incident_facts_incident ON incident_facts (incident_id, occurred_at);
