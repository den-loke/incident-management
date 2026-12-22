-- Promoting an alert to an incident is claimed first, so two people clicking
-- "Create incident" at once open one incident, not two (issue #150).
ALTER TABLE oncall_alerts ADD COLUMN promote_claimed_at TEXT;
