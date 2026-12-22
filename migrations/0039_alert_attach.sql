-- Issue #227: an alert can be attached to an incident that is already open
-- (instead of promoted to a new one). attached_by is who attached it; NULL
-- means the alert is unlinked or was promoted (it started its incident).
ALTER TABLE oncall_alerts ADD COLUMN attached_by TEXT;
