-- Automatic drill archiving (#626): drills archive 7 days after they close.
-- An unarchived drill isn't archived again at once: the 7 days count from
-- the unarchive, kept here.
ALTER TABLE incidents ADD COLUMN unarchived_at TEXT;
