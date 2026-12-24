/// <reference types="@cloudflare/workers-types" />

// Environment bindings. See docs/ARCHITECTURE.md §10.
export interface Env {
  // Durable Object namespace: one instance per incident.
  INCIDENT: DurableObjectNamespace;
  // Durable Object namespace: single-instance monotonic incident-number counter.
  INCIDENT_COUNTER: DurableObjectNamespace;
  // D1: incident data + internal status page (source of truth).
  DB: D1Database;
  // Static SPA assets (built from web/ into ./public). Optional so unit tests
  // (which don't bind ASSETS) still type-check; the fetch handler guards on it.
  ASSETS?: Fetcher;

  // --- Secrets / vars (per-deployment) ---
  DEPLOYMENT_ENV?: string; // explicit Wrangler environment; only "test" permits scaling or practice API
  TIME_SCALE?: string; // response-timer divisor >= 1; ignored outside test, default 1
  SLACK_TEAM_ID: string; // the one workspace this install serves
  SLACK_BOT_TOKEN: string; // outbound Web API
  SLACK_SIGNING_SECRET: string; // verify inbound Events API signatures
  SLACK_CLIENT_ID: string; // Sign in with Slack (OIDC)
  SLACK_CLIENT_SECRET: string;
  OPENAI_API_KEY: string;
  // Non-secret vars choosing OpenAI models (src/ai/models.ts). FAST: classifier,
  // in-channel answers, web Ask. SMART: auto-summaries, post-mortem drafts.
  // Both fall back to the legacy OPENAI_MODEL, then gpt-4o-mini.
  OPENAI_MODEL_FAST?: string;
  OPENAI_MODEL_SMART?: string;
  OPENAI_MODEL?: string;

  STATUSPAGE_API_KEY?: string; // optional: enables the 👍-gated Statuspage mirror
  STATUSPAGE_PAGE_ID?: string;
  STATUSPAGE_MIN_SEVERITY?: string; // sev1 | sev2 | sev3: lowest severity proposed to Statuspage (default sev2)
  /** Drills-only mode (#547): "true" refuses real incidents and alerts, offers /drill. Default off. */
  DRILLS_ONLY?: string;
  /** Incident channel names, e.g. "eng-incident-{date}-{number}" ({date} = UTC yyyy-mm-dd raised); default "inc-{number}" (#618). */
  CHANNEL_NAME_PATTERN?: string;
  SEVERITY_SCHEME?: string; // sev (SEV1–3, default) | p0 (P0–P3) | p1 (P1–P4): how severities are shown and picked (#381)
  /** Per-user MCP sign-in through Claude (#382): the pinned Claude assertion
   * issuer, https://identity.anthropic.com/issuers/<id>. Set outside the repo. */
  MCP_EMA_ISSUER?: string;
  /** Per-user MCP sign-in: the one email domain allowed. Set outside the repo. */
  MCP_ALLOWED_EMAIL_DOMAIN?: string;
  STATUSPAGE_API_BASE?: string; // override the Statuspage API URL (tests / a fake)
  RECALLAI_API_KEY?: string; // optional: call transcription (later)

  // --- Optional: enables Jira action-item export on post-mortem publish ---
  JIRA_BASE_URL?: string; // e.g. https://acme.atlassian.net
  JIRA_EMAIL?: string; // account email for basic auth
  JIRA_API_TOKEN?: string; // Atlassian API token
  JIRA_PROJECT_KEY?: string; // e.g. INC
  JIRA_ISSUE_TYPE?: string; // defaults to "Task"

  AUTH_MODE?: string; // "bypass" for E2E; unset/"slack" in prod
  // Fake Slack/OpenAI clients (src/clients/deps.ts). Unset: follows AUTH_MODE=bypass.
  // "1"/"true" or "0"/"false" forces it. Ignored when DEPLOYMENT_ENV=production.
  FAKE_INTEGRATIONS?: string;

  // Public base URL of the deployed dashboard (e.g. https://incident-management-test.<sub>.workers.dev).
  // When set, Slack messages include a "View in dashboard" deep link back to the web UI.
  APP_BASE_URL?: string;

  // --- On-call (see docs/SPEC_ONCALL.md §7). All optional with sensible defaults. ---
  ONCALL_TZ?: string; // IANA tz for rotation changeover; default Australia/Melbourne
  ONCALL_ROTATION_DAYS?: string; // shift length in days; default 7 (weekly)
  ONCALL_ACK_TIMEOUT_MIN?: string; // minutes before escalating a level; default 10
  ONCALL_MANAGER?: string; // Slack user id — level-1 backstop mention
  ONCALL_FALLBACK_CHANNEL?: string; // Slack channel id if nobody is on call
  ONCALL_ALERT_SECRET?: string; // HMAC secret for POST /api/alerts
  ZENDESK_WEBHOOK_SECRET?: string; // HMAC secret for POST /api/alerts/zendesk (Zendesk trigger webhook). Unset = receiver disabled.
  ONCALL_TWILIO_ACCOUNT_SID?: string; // unset = Twilio notifier disabled
  ONCALL_TWILIO_AUTH_TOKEN?: string; // also validates inbound Twilio webhooks
  ONCALL_TWILIO_FROM?: string; // Twilio sending number (E.164)
  ONCALL_CHANNEL_POLICY?: string; // optional override of the L0/L1/L2 channel policy

  // --- Response teams = linked Slack user groups (see ROADMAP "Teams"). ---
  // Slack usergroup ids (the "S…" ids from usergroups.list). Membership is
  // managed IN SLACK; we only store which group is which team. Unset = that team
  // is unconfigured (resolves to an empty roster, never an error).
  TEAM_ENGINEERING_USERGROUP?: string;
  TEAM_SUPPORT_USERGROUP?: string;
  // Stakeholders response team: a Slack usergroup whose members are auto-invited
  // to every new incident channel (in addition to the Home-tab opt-in list).
  TEAM_STAKEHOLDERS_USERGROUP?: string;

  // --- Practice API (test env only; see src/practice/api.ts). Fails closed
  // unless DEPLOYMENT_ENV is exactly "test" AND PRACTICE_API_TOKEN is set. ---
  PRACTICE_API_TOKEN?: string;

  // --- Partner status-page monitor (see ROADMAP "Alert routing" killer case). ---
  // JSON array of watched partners: [{"id","name","url"}] where url is a
  // Statuspage.io-style summary endpoint (…/api/v2/status.json). Unset = disabled.
  PARTNER_STATUS_FEEDS?: string;
}
