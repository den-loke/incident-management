-- Test drills can be retained for human inspection across nightly purge-all.
-- NULL preserves existing cleanup behaviour; real incidents never receive a keep.
ALTER TABLE incidents ADD COLUMN keep_until TEXT NULL;
