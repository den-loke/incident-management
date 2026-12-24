-- When the problem really began (#606), which can be before the incident was
-- raised (created_at). Optional and empty by default; created_at never changes.
-- Time to detect is started_at → created_at, shown only when this is set.
ALTER TABLE incidents ADD COLUMN started_at TEXT;
ALTER TABLE incidents ADD COLUMN started_at_by TEXT; -- audit-style actor who last set it
