-- Force close (#557): one person closes an incident without the two-person
-- resolve, typically an accidental trigger. It ends resolved like any other;
-- these columns say it was force closed, by whom and why. Force-closed
-- incidents are left out of metrics, as drills are.
ALTER TABLE incidents ADD COLUMN force_closed_at TEXT;
ALTER TABLE incidents ADD COLUMN force_closed_by TEXT;
ALTER TABLE incidents ADD COLUMN force_close_reason TEXT;
ALTER TABLE incidents ADD COLUMN force_close_note TEXT;
