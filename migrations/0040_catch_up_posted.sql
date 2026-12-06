-- AI catch-up for people who join an incident channel late. The catch-up is
-- posted in the channel, so one recent post serves everyone who joins soon
-- after it. last_catch_up_at is when the latest one was claimed (set before the
-- model call, so two joins at once write one catch-up); last_catch_up_ts is its
-- Slack message ts, used to thread the "this still covers you" note under it.
ALTER TABLE incidents ADD COLUMN last_catch_up_at TEXT;
ALTER TABLE incidents ADD COLUMN last_catch_up_ts TEXT;
