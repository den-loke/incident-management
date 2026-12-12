-- A fourth stored severity rank (#381): sev4, the lowest tier of the P0–P3
-- and P1–P4 schemes (src/status/severityScheme.ts). It behaves like sev3.
--
-- SQLite can't widen a CHECK constraint in place. As in 0032, the column is
-- swapped instead of rebuilding the incidents table: add a new column with the
-- wider CHECK, copy every value, drop the old column, rename. The end state is
-- one `severity` column allowing sev1..sev4. No rows are deleted, and no other
-- table is touched (a table rebuild would fire ON DELETE CASCADE on children).
ALTER TABLE incidents ADD COLUMN severity_v2 TEXT NOT NULL DEFAULT 'sev2'
  CHECK (severity_v2 IN ('sev1', 'sev2', 'sev3', 'sev4'));
UPDATE incidents SET severity_v2 = severity;
ALTER TABLE incidents DROP COLUMN severity;
ALTER TABLE incidents RENAME COLUMN severity_v2 TO severity;
