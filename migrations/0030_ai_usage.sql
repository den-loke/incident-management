-- One shared counter of model (OpenAI) calls per UTC day across the deployment:
-- web Ask and the Slack bot (classifier, in-channel answers, auto-summaries)
-- draw from the same daily cap (issues #98, #176).
CREATE TABLE IF NOT EXISTS ai_usage (
  day   TEXT PRIMARY KEY,           -- YYYY-MM-DD (UTC)
  calls INTEGER NOT NULL DEFAULT 0
);
