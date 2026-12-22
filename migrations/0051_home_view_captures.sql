-- Test-only capture of the last App Home view published per user (#552), so the
-- scheduled E2E run can assert what the Home tab shows: Slack has no API to read
-- a user's Home tab back. Written only when DEPLOYMENT_ENV is "test"; production
-- never writes here. Read through GET /api/practice/home/:userId.
CREATE TABLE IF NOT EXISTS home_view_captures (
  slack_user_id TEXT PRIMARY KEY,
  blocks        TEXT NOT NULL,
  drills_only   INTEGER NOT NULL DEFAULT 0,
  published_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
