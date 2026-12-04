-- Action items get a real owner (Slack user) and a due date, so overdue ones
-- can be nudged (#275). `owner` stays as the display text.
ALTER TABLE postmortem_action_items ADD COLUMN owner_slack_id TEXT;
ALTER TABLE postmortem_action_items ADD COLUMN due_at TEXT;
ALTER TABLE postmortem_action_items ADD COLUMN nudge_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE postmortem_action_items ADD COLUMN last_nudged_at TEXT;
