-- Starter status-page components (2026-12-03): the seeded defaults. Since #465
-- the list is editable on the web settings page (add, rename, reorder, archive).
-- INSERT OR IGNORE so a component a sink already created is never overwritten.
INSERT OR IGNORE INTO components (id, name) VALUES
  ('cmp_ordering', 'Ordering'),
  ('cmp_web_ordering', 'Web ordering'),
  ('cmp_payments', 'Payments'),
  ('cmp_loyalty', 'Loyalty'),
  ('cmp_office', 'LOKE Office'),
  ('cmp_pos', 'POS integrations');
