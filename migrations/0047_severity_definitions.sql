-- Severity definitions (#383): the team's own wording for each severity tier,
-- edited on the web settings page. One row per stored rank (sev1..sev4), so a
-- definition keeps its meaning whichever scheme (#381) labels it. A tier with
-- no row uses the built-in default in src/status/severityDefinitions.ts, so the
-- table starts empty and nobody has to visit the page. Additive only.
CREATE TABLE IF NOT EXISTS severity_definitions (
  severity   TEXT PRIMARY KEY CHECK (severity IN ('sev1', 'sev2', 'sev3', 'sev4')),
  short_text TEXT NOT NULL,
  full_text  TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
