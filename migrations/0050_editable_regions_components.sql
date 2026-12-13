-- Editable regions and components (#465): two optional settings (NORTH_STAR
-- invariant 1) with today's lists as the seeded defaults, so nobody has to
-- visit the settings page. Additive only: no column or row is dropped.
--
-- Regions move from a constant in code to this table. The ids stay exactly
-- the same (au, sg, uk, us) so every stored JSON array on incidents and
-- maintenance windows reads as before, and an empty array still means all.
-- A region is never deleted: removing one archives it (archived_at), so old
-- rows still name it and ids are never reused.
CREATE TABLE IF NOT EXISTS regions (
  id          TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  position    INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  updated_by  TEXT,
  updated_at  TEXT
);
INSERT OR IGNORE INTO regions (id, label, position) VALUES
  ('au', 'Australia', 0),
  ('sg', 'Singapore', 1),
  ('uk', 'UK', 2),
  ('us', 'USA', 3);

-- Components get an explicit order (seeded from today's alphabetical order)
-- and the same archive flag. Renaming changes only `name`; the id, which the
-- Statuspage mirror and stored incidents use, never changes.
ALTER TABLE components ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
ALTER TABLE components ADD COLUMN archived_at TEXT;
UPDATE components SET position = (SELECT COUNT(*) FROM components c2 WHERE c2.name < components.name);
