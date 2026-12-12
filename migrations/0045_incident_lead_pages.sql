-- Unclaimed Engineering Lead page (#368). An incident that is a Full response
-- only because of its severity (partner or minor route at SEV1/SEV2) and has
-- no Engineering Lead gets one page to Engineering on-call after the
-- severity's window. One row per incident:
--   eligible_since: when the sweep first saw it needing a lead (the window
--                   runs from here; the row is dropped if it stops qualifying
--                   before the page, so the window restarts next time);
--   paged_at / alert_id: set once paged. A paged row is never paged again.
CREATE TABLE IF NOT EXISTS incident_lead_pages (
  incident_id    TEXT PRIMARY KEY REFERENCES incidents(id),
  eligible_since TEXT NOT NULL,
  paged_at       TEXT,
  alert_id       TEXT
);
