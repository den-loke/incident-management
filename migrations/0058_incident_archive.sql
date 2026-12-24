-- Archiving drills and force-closed incidents (#624): the Slack channel is
-- archived and the incident leaves the default lists (web, App Home, MCP).
-- Nothing is deleted; Unarchive clears these. Metrics are unchanged.
ALTER TABLE incidents ADD COLUMN archived_at TEXT;
ALTER TABLE incidents ADD COLUMN archived_by TEXT; -- audit-style actor
