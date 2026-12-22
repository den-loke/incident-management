-- Support-only route (#202): a minor incident that's ours but needs no
-- Engineering. Tracked and reported, Customer Support Lead only, no paging.
--
-- SQLite can't change a CHECK constraint in place, and rebuilding the
-- incidents table would fire ON DELETE CASCADE on its children. Instead the
-- column is swapped: add a new one with the wider CHECK, copy, drop the old
-- one, rename. No rows are deleted or rewritten anywhere else.
ALTER TABLE incidents ADD COLUMN routing_path_v2 TEXT NOT NULL DEFAULT 'internal'
  CHECK (routing_path_v2 IN ('internal', 'external', 'support'));
UPDATE incidents SET routing_path_v2 = routing_path;
ALTER TABLE incidents DROP COLUMN routing_path;
ALTER TABLE incidents RENAME COLUMN routing_path_v2 TO routing_path;
