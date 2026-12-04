-- Monitoring soak (#280): "keep it open until we've had 24 hours of quiet".
-- monitoring_until is the check-back time set with the Monitoring status; while
-- it is in the future the stale-update reminders pause. soak_prompted_at records
-- that the one "Soak ended. Resolve, or extend?" prompt has been posted.
ALTER TABLE incidents ADD COLUMN monitoring_until TEXT;
ALTER TABLE incidents ADD COLUMN soak_prompted_at TEXT;
