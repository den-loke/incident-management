-- Who was told "reactions don't confirm, use the buttons" on a button-only
-- prompt (#350). One row per person per prompt message, so toggling ✅ on and
-- off sends at most one hint. Keyed by incident_id too, so drill purge can
-- clear it with the incident's other rows.
CREATE TABLE IF NOT EXISTS incident_suggestion_hints (
  incident_id   TEXT NOT NULL,
  channel       TEXT NOT NULL,
  ts            TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  sent_at       TEXT NOT NULL,
  PRIMARY KEY (channel, ts, slack_user_id)
);
CREATE INDEX IF NOT EXISTS idx_suggestion_hints_incident ON incident_suggestion_hints (incident_id);
