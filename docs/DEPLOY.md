# Deploying — two URLs, two Slack workspaces

The Worker ships in two named environments (`test`, `production`) defined in
`wrangler.jsonc`. Each has its own worker name, its own D1 database, and its own
set of secrets. One deployment == one Slack workspace == one Statuspage page
(single-tenant, per `docs/ARCHITECTURE.md`).

| Env          | Worker name                | URL (workers.dev)                                          | Slack          |
| ------------ | -------------------------- | ---------------------------------------------------------- | -------------- |
| `test`       | `incident-management-test` | `https://incident-management-test.<subdomain>.workers.dev` | test workspace |
| `production` | `incident-management`      | `https://incident-management.<subdomain>.workers.dev`      | real workspace |

`<subdomain>` is your account's workers.dev subdomain (set once in the Cloudflare
dashboard under Workers & Pages). Custom domains can be attached later per env —
nothing in the code assumes workers.dev; the OIDC `redirect_uri` is derived from
the incoming request origin.

## One-time per environment

Do this once for `test`, then again for `production`.

### 1. Create the D1 database and paste its id into `wrangler.jsonc`

```bash
npx wrangler d1 create incident-management-test        # (or -prod for production)
```

Copy the printed `database_id` into the matching
`env.<name>.d1_databases[0].database_id` in `wrangler.jsonc` (they currently hold
`PLACEHOLDER_...`).

### 2. Apply migrations to that database

```bash
npx wrangler d1 migrations apply incident-management-test --remote
```

### 3. Create the Slack app for that workspace

- **Sign in with Slack (OpenID Connect):** add redirect URL
  `https://incident-management-test.<subdomain>.workers.dev/auth/callback`.
  Grant the `openid` and `profile` scopes.
- **Event Subscriptions:** request URL
  `https://incident-management-test.<subdomain>.workers.dev/slack/events`
  (the Worker answers the `url_verification` challenge automatically).
- **Interactivity & Shortcuts:** turn on Interactivity and set the request URL
  `https://incident-management-test.<subdomain>.workers.dev/slack/interactivity`.
  This is what delivers role-claim buttons, the joint-resolve Confirm button, the
  Home-tab stakeholder toggle, AND the declare-modal submission (`view_submission`)
  — shared by the Home-tab "Declare incident" button and `/incident declare`.
- **Slash Commands:** create one command `/incident` with request URL
  `https://incident-management-test.<subdomain>.workers.dev/slack/commands`.
  A single command carries all subcommands — `declare` (bare opens the shared
  declare modal (name + severity), or pass a title to declare immediately),
  `update <text>`, `status <investigating|identified|monitoring> [note]`,
  `resolve [note]`, and `help`. No extra bot scopes are needed beyond those
  already granted (`chat:write`, `channels:manage`, `channels:read`,
  `channels:history`; `channels:manage` also covers `conversations.setTopic`, which
  keeps the incident channel topic as a live status line); the modal uses `views.open`/`views.publish`, which
  chat:write covers.
- Note the **Client ID**, **Client Secret**, **Signing Secret**, **Bot token**
  (`xoxb-…`), and the workspace **Team ID** (`T…`).

#### Linked response teams (optional)

The **Teams** page and the stakeholder auto-invite read Slack **user groups**, so
the bot needs the **`usergroups:read`** scope (Slack app → *OAuth & Permissions* →
*Bot Token Scopes*). To let the **Home-tab stakeholder button manage the
Stakeholders group directly** (add/remove the clicker), also grant
**`usergroups:write`**. To render user @mentions as **names** in the web UI (Teams
page, incident roles, on-call) rather than raw `U…` ids, also grant **`users:read`**
(the web app resolves ids via `users.list`, cached durably in the `slack_users`
table so a departed user still resolves on historical incidents). Adding a scope
forces a **reinstall** (which re-mints the `xoxb-` bot token — reset the
`SLACK_BOT_TOKEN` secret afterward). Without
`usergroups:read`, a linked team resolves to an **empty roster** (never an error);
without `usergroups:write`, the Home-tab button falls back to a local opt-in list.
On Slack's **free plan** user groups are deactivated (`no_such_subteam`); the app
then falls back to member lists managed on the web **Teams** page, so on-call and
stakeholder invites still work without a paid plan.

Then set the usergroup ids as `vars` (they're config, not secrets) for the env —
find an id via Slack's `usergroups.list` (each entry has an `id` like `S0…`):

- `TEAM_ENGINEERING_USERGROUP` — the Engineering response group
- `TEAM_SUPPORT_USERGROUP` — the Customer Support response group
- `TEAM_STAKEHOLDERS_USERGROUP` — the Stakeholders group; its members are
  **auto-invited to every new incident channel**. When set (and `usergroups:write`
  is granted), the Home-tab "stakeholder" button **adds/removes the clicker from
  this group** — the Slack group is the single source of truth. Unset = the button
  uses a local opt-in list instead.

### 4. Set secrets for that environment

**Non-secret config lives in `wrangler.jsonc` `vars`** (committed, per-env — named
envs don't inherit, so each env repeats its block). For `test` these are already
set: `APP_BASE_URL`, `SLACK_CLIENT_ID` (public — it's in the OAuth redirect),
`SLACK_TEAM_ID`, and the on-call defaults (`ONCALL_TZ`, `ONCALL_ROTATION_DAYS`,
`ONCALL_ACK_TIMEOUT_MIN`). Non-secret identifiers for optional features go here too
when you enable them: `STATUSPAGE_PAGE_ID`, `JIRA_BASE_URL`, `JIRA_EMAIL`,
`JIRA_PROJECT_KEY`, `JIRA_ISSUE_TYPE`, `ONCALL_MANAGER`, `ONCALL_FALLBACK_CHANNEL`,
`ONCALL_TWILIO_ACCOUNT_SID`, `ONCALL_TWILIO_FROM`, `ONCALL_CHANNEL_POLICY`.

**Secrets are ONLY real credentials** — set via `wrangler secret put`:

```bash
npx wrangler secret put SLACK_BOT_TOKEN      --env test
npx wrangler secret put SLACK_SIGNING_SECRET --env test
npx wrangler secret put SLACK_CLIENT_SECRET  --env test
npx wrangler secret put OPENAI_API_KEY       --env test
# Optional tokens, as you enable each feature:
npx wrangler secret put STATUSPAGE_API_KEY   --env test   # + STATUSPAGE_PAGE_ID as a var
npx wrangler secret put JIRA_API_TOKEN       --env test   # + JIRA_* ids as vars
npx wrangler secret put ONCALL_ALERT_SECRET  --env test
npx wrangler secret put ONCALL_TWILIO_AUTH_TOKEN --env test
npx wrangler secret put ZENDESK_WEBHOOK_SECRET --env test  # enables POST /api/alerts/zendesk
```

A `vars` entry and a same-named secret CONFLICT — a value is either a var or a
secret, never both. Do NOT set `AUTH_MODE` in a real deployment — leave it unset so
Slack OIDC is enforced. `AUTH_MODE=bypass` is for the test runner and local
no-Slack dev only.

### 5. Deploy

```bash
npx wrangler deploy --env test          # or --env production
```

Open the URL, click **Sign in with Slack**, approve — you land on the status page.
An account outside the configured `SLACK_TEAM_ID` is rejected at the callback.

## Day-to-day

```bash
npm run dev                         # local, http://localhost:8787
npx wrangler deploy --env test
npx wrangler deploy --env production
```

## Test-only time compression

`wrangler.jsonc` sets these **non-secret vars** in `env.test.vars`:

```json
{
  "DEPLOYMENT_ENV": "test",
  "TIME_SCALE": "60"
}
```

`env.production.vars` sets `DEPLOYMENT_ENV=production` and does not set
`TIME_SCALE`. The code ignores `TIME_SCALE` unless `DEPLOYMENT_ENV` is exactly
`test` — a missing, unknown or production identity always uses scale 1, regardless
of auth mode, URL or request parameters. Missing, non-finite or below-1 scale
values also fall back to 1. Do not label a production deployment as `test`.

At scale 60:

| Response timer | Normal | Test eligibility/due time |
| --- | --- | --- |
| Incident update alarm (initial and repeat) | 15 min | ~15 sec |
| SEV1/2 stale-update reminder and repeat cooldown | 15 min | 15 sec |
| SEV3 stale-update reminder and repeat cooldown | 60 min | 60 sec |
| On-call acknowledgement timeout (default) | 10 min | 10 sec |

Configured `ONCALL_ACK_TIMEOUT_MIN` values are divided by the same scale. **Cron
still runs once per minute:** reminders and on-call escalation are delivered on
the next sweep after eligibility, up to roughly another minute plus scheduler
jitter. DO alarms do not wait for cron. Real timestamps, on-call rotation/calendar
schedules, maintenance windows, partner polling and unrelated timeouts stay
unchanged. Reminder text and escalation-path displays keep the normal policy
durations, while elapsed ages remain wall-clock time.

To restore normal timing in test, set `env.test.vars.TIME_SCALE` to `"1"` (or
remove it) and redeploy with `npx wrangler deploy --env test`. Existing DO alarms
keep their persisted due time until they fire and reschedule; cron sweeps use the
new thresholds immediately. No database migration is needed.

## Auth model (recap)

- Dashboard routes (`/`, `/auth/*`) are gated by a signed session cookie minted
  after Slack OIDC. The whole UI is behind login day-one.
- `/slack/events` authenticates **independently** by Slack's HMAC signature and
  never touches OIDC.
- The `team_id === SLACK_TEAM_ID` check on the OIDC callback is the authorization
  gate: any member of the workspace is allowed, everyone else is rejected.

## Zendesk webhook receiver (optional alert source)

Turns a Zendesk trigger into an alert (an extra source alongside `POST /api/alerts`).
This is a **webhook**, not mail ingestion — no IMAP/SMTP, no mailbox polling.

1. **Set the shared secret** (above): `wrangler secret put ZENDESK_WEBHOOK_SECRET`.
   The receiver is disabled while this is unset (all requests → `401`).
2. **Create a Zendesk webhook** (Admin Center → Apps and integrations → Webhooks →
   *Create webhook*, "Trigger or automation"):
   - **Endpoint URL**: `https://<your-worker-host>/api/alerts/zendesk`
   - **Request method**: `POST`, **Format**: JSON
   - **Authentication**: none here — we verify a signature header instead (next step).
3. **Sign the request.** We verify `X-Signature: sha256=<hex>` = HMAC-SHA256 of the
   **raw JSON body** keyed on `ZENDESK_WEBHOOK_SECRET` (same scheme as `/api/alerts`).
   Add the header in the webhook config. (If you front the webhook with a small relay
   that computes the HMAC, point Zendesk at the relay; native Zendesk signing keys are
   not used by this receiver.)
4. **Create a trigger** (Admin Center → Objects and rules → Triggers) that fires the
   webhook — e.g. *Ticket is assigned to group = "Escalations"*. Under **Actions →
   Notify webhook**, select the webhook and template the JSON body:
   ```json
   {
     "ticket": {
       "id": "{{ticket.id}}",
       "subject": "{{ticket.title}}",
       "description": "{{ticket.description}}",
       "priority": "{{ticket.priority}}",
       "status": "{{ticket.status}}",
       "url": "{{ticket.link}}"
     }
   }
   ```

**Mapping** (`src/oncall/zendesk.ts`): `priority` urgent→SEV1, high→SEV2, else SEV3;
`status` solved/closed → an alert **resolve** (recovery), anything else → **firing**;
`dedup_key = zendesk:<ticket id>` so re-fires fold and a later solved webhook closes
the open alert. Defaults to **`route:"external"`** (customer-facing → comms notice +
Create-incident button, no on-call page); send `"route":"internal"` in the body to page.

## MCP connector: agent tokens

`POST /mcp` authenticates each agent with its own token. There's no shared
secret any more: the old `MCP_TOKEN` secret is gone and is ignored if still set.

1. Apply migrations (`0023_mcp_agent_tokens.sql` creates the token table).
2. Sign in to the web UI as an **Engineering team** member and open **MCP agents**.
3. Create one token per agent (for example `claude-desktop-den`). Copy it straight
   away, because it's shown once.
4. Configure the MCP client with `Authorization: Bearer <token>`.
5. Optionally delete the old secret: `npx wrangler secret delete MCP_TOKEN --env <env>`.

A token stops working as soon as the person who created it leaves the
Engineering team (or the workspace), and comes back if they rejoin. Revoke a
token on the same page to kill it for good. Every action an agent takes is
audited as `mcp:<agent name>`, with the token's id (`agent_token_id`) in the
row's detail. Two active tokens may share a name; the agents page warns when
you create one and shows each token's short id, which the audit log shows too.

## Practice API (test env only, optional)

Lets an agent run whole practice incidents against the **test** deployment over
HTTP. It fails closed: every `/api/practice/*` request returns
`404 practice_api_disabled` unless `DEPLOYMENT_ENV` is exactly `test` (already set
in `wrangler.jsonc` for `--env test`; production is `production`) **and**
`PRACTICE_API_TOKEN` is set. Never put the token on production.

```bash
openssl rand -hex 32 | wrangler secret put PRACTICE_API_TOKEN --env test
```

The agent sends `Authorization: Bearer <token>`. Every write names a `persona`,
one of `incident_commander`, `engineer`, `support`, `customer_success`. A persona
is a simulated actor label, not a permission: it is recorded as
`practice:<persona>` in the audit log, shown inline on timeline updates, and
stored as the author of channel messages.

| Method + path | Body | What it does |
|---|---|---|
| `POST /api/practice/incidents` | `persona`, `name`, optional `body`, `severity` (`sev1`–`sev3`), `routing_path` | Declares an incident (real Slack channel in the test workspace). `201 {incidentId, channelId}` |
| `GET /api/practice/incidents/:id` | none | Incident detail + timeline, channel transcript, pending resolution request |
| `POST /api/practice/incidents/:id/updates` | `persona`, `body`, optional `status` (`investigating`/`identified`/`monitoring`) | Timeline update. `status: "resolved"` is refused (`use_resolve_flow`) |
| `POST /api/practice/incidents/:id/messages` | `persona`, `text` | Posts in the incident channel as `[practice:<persona>]` and records it in the transcript |
| `POST /api/practice/incidents/:id/resolve` | `persona`, optional `body` | Requests resolution |
| `POST /api/practice/incidents/:id/resolve/confirm` | `persona` | Confirms; `409 same_person` if it is the requesting persona |

Errors: `401 unauthorized` (missing/wrong token), `400 invalid_persona` (lists
the valid set), `404 not_found` (unknown incident). Responses never echo the
token. Status-page actions and Slack-interaction emulation are out of scope.

## Drills (practice and E2E incidents)

An incident is a **drill** when it's declared through the practice API, or when
its name starts with `[E2E]` or `[DRILL]` (use this prefix for persona runs
through real Slack). Drills run through the real engine and Slack channel, but
they're left out of Insights, reports (and the CSV), history and follow-ups.

### Drill mode and drill teams

A drill never involves the real teams. It uses the three **drill teams** on the
web Teams page (Drill Engineering, Drill Support, Drill Stakeholders), which are
always managed in the app. Add people who have agreed to take part.

- Start one with `/incident drill <title>` in Slack, or tick "This is a drill" on
  the web declare form. The incident is named `[DRILL] <title>` and its channel
  `inc-<n>-drill`.
- Only Drill Stakeholders are invited. The real stakeholders, the real on-call
  rotation and `ONCALL_MANAGER` are never invited, paged or named.
- Nothing is proposed to Statuspage (unless `STATUSPAGE_API_BASE` points at a
  stand-in) and nothing is created in or exported to Jira.
- `/incident drill page` in the drill's channel (or "Page the drill on-call" on
  the web) sends a real page through the normal escalation ladder: Slack, then
  SMS and a voice call per the channel policy, to the member's mobile number on
  the Teams page. Pages take turns through Drill Engineering in list order;
  level 1 is the next person, level 2 an @channel in the drill's own channel.
  Every page, text and call says it is a drill. The page stops when someone
  acknowledges it or the drill is resolved.

After a run, clean up on the test env:

```bash
curl -X POST -H "Authorization: Bearer $PRACTICE_API_TOKEN" \
  https://incident-management-test.<subdomain>.workers.dev/api/practice/drills/purge
```

This archives every drill's Slack channel and deletes the drill rows. Real
incidents are never touched, and audit log entries are kept.
