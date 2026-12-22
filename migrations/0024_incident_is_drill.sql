-- Drill (practice / E2E) incidents. A drill runs through the real engine, Slack
-- channel and all, but is left out of analytics (insights, reporting, history,
-- follow-ups) and can be purged from the test env after a run. Defaults to 0 so
-- every existing incident stays a real one.
ALTER TABLE incidents ADD COLUMN is_drill INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_incidents_is_drill ON incidents (is_drill) WHERE is_drill = 1;
