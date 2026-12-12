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

-- Baseline: incidents that already need a lead when this ships are marked as
-- handled (paged_at set, no alert), so deploying never fires a burst of pages
-- for incidents that have been open for a while. The page applies to
-- incidents that start needing a lead from now on.
INSERT OR IGNORE INTO incident_lead_pages (incident_id, eligible_since, paged_at, alert_id)
  SELECT i.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL
    FROM incidents i
   WHERE i.status != 'resolved'
     AND i.severity IN ('sev1', 'sev2')
     AND i.routing_path IN ('external', 'support')
     AND NOT EXISTS (SELECT 1 FROM incident_roles r WHERE r.incident_id = i.id AND r.role = 'engineering_lead');
