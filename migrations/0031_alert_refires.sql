-- Issue #187: re-fires were appended to oncall_alerts.body as raw
-- "↻ re-fired at <ISO>" lines, which then became the incident's opening message
-- on promotion. Count them in their own columns instead; body stays the
-- alert's own description. Additive only.
ALTER TABLE oncall_alerts ADD COLUMN refire_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE oncall_alerts ADD COLUMN last_fired_at TEXT;
