-- Every Slack message posted for an alert that carries its Ack / Create incident
-- buttons (pages at each level, and the external-route notice). On recovery the
-- messages are rewritten to "Recovered" with the buttons removed (issue #167).
-- No FK to oncall_alerts so cleanup of alerts never trips on these rows.
CREATE TABLE IF NOT EXISTS oncall_alert_messages (
  alert_id   TEXT NOT NULL,
  channel    TEXT NOT NULL,
  ts         TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (alert_id, channel, ts)
);
