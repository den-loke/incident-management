-- Stale-update reminders back off (#267): how many nudges have gone out since
-- the incident's last update. Reset to 0 when an update lands after a nudge.
ALTER TABLE incidents ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0;
