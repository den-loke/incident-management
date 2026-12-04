-- The pinned incident card shows the latest auto-generated summary as a small
-- "Current summary" note, so the channel only needs a brief labelled line.
-- Additive only: two nullable columns, nothing rewritten or deleted.
ALTER TABLE incidents ADD COLUMN current_summary TEXT;
ALTER TABLE incidents ADD COLUMN current_summary_at TEXT;
