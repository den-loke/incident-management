-- The pinned incident card shows the latest human-written update: its text,
-- who wrote it and when. Additive only: three nullable columns, nothing
-- rewritten or deleted.
ALTER TABLE incidents ADD COLUMN latest_update TEXT;
ALTER TABLE incidents ADD COLUMN latest_update_by TEXT;
ALTER TABLE incidents ADD COLUMN latest_update_at TEXT;
