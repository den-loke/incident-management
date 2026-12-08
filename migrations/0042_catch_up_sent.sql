-- Who got a late-joiner catch-up, and when (#336). A person who leaves and
-- rejoins an incident channel within the cooldown gets no second AI catch-up.
-- One row per person per incident; sent_at is claimed before the model call so
-- rapid rejoins write one catch-up.
CREATE TABLE IF NOT EXISTS incident_catch_ups (
  incident_id   TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  sent_at       TEXT NOT NULL,
  PRIMARY KEY (incident_id, slack_user_id)
);
