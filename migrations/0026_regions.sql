-- Affected regions (Dennis, 2026-12-03): most incidents and maintenance only touch
-- one region. Stored as a JSON array of region ids from the fixed list in
-- src/regions.ts. Empty array = all regions (the default, and what every existing
-- row means).
ALTER TABLE incidents ADD COLUMN regions TEXT NOT NULL DEFAULT '[]';
ALTER TABLE maintenance_windows ADD COLUMN regions TEXT NOT NULL DEFAULT '[]';
