-- Per-user MCP identity through Claude's Enterprise Managed Auth (#382).
--
-- mcp_user_tokens: short-lived access tokens issued by POST /oauth/token in
-- exchange for a verified identity assertion (ID-JAG). Like agent tokens, only
-- a SHA-256 digest is stored. Each one is tied to the Slack user the
-- assertion's email resolved to, and expires within an hour.
CREATE TABLE IF NOT EXISTS mcp_user_tokens (
  token_hash    TEXT PRIMARY KEY,
  slack_user_id TEXT NOT NULL,
  sub           TEXT NOT NULL,
  issuer        TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_mcp_user_tokens_expires ON mcp_user_tokens (expires_at);

-- mcp_assertion_jtis: each assertion's jti is accepted once, until it expires,
-- so a captured assertion can't be exchanged again.
CREATE TABLE IF NOT EXISTS mcp_assertion_jtis (
  issuer     TEXT NOT NULL,
  jti        TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (issuer, jti)
);
