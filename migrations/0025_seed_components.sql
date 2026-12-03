-- Starter status-page components (Dennis, 2026-12-03). The list is fixed in code,
-- per NORTH_STAR (no config surfaces): rename or add here in a new migration.
-- INSERT OR IGNORE so a component a sink already created is never overwritten.
INSERT OR IGNORE INTO components (id, name) VALUES
  ('cmp_ordering', 'Ordering'),
  ('cmp_web_ordering', 'Web ordering'),
  ('cmp_payments', 'Payments'),
  ('cmp_loyalty', 'Loyalty'),
  ('cmp_office', 'LOKE Office'),
  ('cmp_pos', 'POS integrations');
