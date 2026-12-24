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

The app is defined by one manifest, `slack/manifest.template.json`: the display
name, bot user, Home tab, the `/incident` slash command, interactivity, event
subscriptions, the Sign in with Slack redirect URL and every scope. Generate the
filled-in manifest for the environment (it reads `APP_BASE_URL` from
`wrangler.jsonc`):

```bash
npm run slack:manifest -- --env test --out slack/manifest.test.json
# a drills-only install (DRILLS_ONLY=true, see "Drills-only mode"): /drill only, no user-group scopes
npm run slack:manifest -- --env production --drills-only --out slack/manifest.production.json
# or for any host:  npm run slack:manifest -- --base-url https://<host> --name "Incidents"
```

Then in Slack:

1. **New app:** api.slack.com/apps → *Create New App* → *From a manifest* → pick
   the workspace → paste the generated JSON → *Create*.
   **Existing app:** open the app → *App Manifest* → replace the JSON → *Save
   Changes*. Slack lists any scope changes before you save. The manifest also sets
   the app and bot name (`Incidents (<env>)`, or `Incidents` for production); pass
   `--name` to keep an existing app's name.
2. **Install** (or **Reinstall**) the app to the workspace (*Install App*). A
   reinstall after a scope change re-mints the `xoxb-` bot token: reset the
   `SLACK_BOT_TOKEN` secret afterwards (step 4).
3. **Event Subscriptions** shows the request URL as unverified until the worker is
   deployed; once it is, click *Retry* (the worker answers the `url_verification`
   challenge automatically).
4. Note the **Client ID**, **Client Secret** and **Signing Secret** (*Basic
   Information*), the **Bot token** (`xoxb-…`, *OAuth & Permissions*) and the
   workspace **Team ID** (`T…`). They go into `vars` and secrets in step 4, never
   into the repo. The generated `slack/manifest.<env>.json` files are git-ignored;
   they hold only URLs, but there's no need to commit them.

What the manifest sets up, and why:

| Piece | Value | Used for |
| --- | --- | --- |
| Slash command | `/incident` → `/slack/commands`, mentions escaped | All subcommands: `declare`, `update`, `status`, `resolve`, `escalate` (needs `<@U…>` mentions, hence escaping), `drill`, `route`, `request`, `help` |
| Interactivity | `/slack/interactivity` | Role-claim and joint-resolve buttons, the Home-tab stakeholder toggle, the declare modal (`view_submission`) |
| Events | `/slack/events`: `app_home_opened`, `app_mention`, `member_joined_channel`, `message.channels`, `reaction_added` | Home tab, @mentions, channel joins, chat in incident channels, ✅/❌ reactions and alert acks |
| Redirect URL | `/auth/callback`, user scopes `openid`, `profile` | Sign in with Slack for the web UI |
| `chat:write` | `chat.postMessage`, `chat.update`, `chat.postEphemeral` | Every bot message; `views.open`/`views.publish` need no scope |
| `channels:manage` | `conversations.create`, `.archive`, `.invite`, `.setTopic` | Incident channels, invites, the live status topic |
| `channels:read` | `conversations.info`, `conversations.members`, `member_joined_channel` | Reading the current topic, join events, whether an escalated person is already in the channel |
| `channels:history` | `conversations.history`, `conversations.replies`, `message.channels` | AI summaries of the channel; chat-driven updates in incident channels |
| `app_mentions:read` | `app_mention` | `@app` questions and commands |
| `reactions:read` / `reactions:write` | `reaction_added` / `reactions.add`, `.remove` | ✅/❌ decisions and alert acks |
| `pins:write` | `pins.add` | Pinning the incident dashboard |
| `commands` | | The `/incident` slash command |
| `usergroups:read` / `usergroups:write` | `usergroups.users.list` / `.update` | Linked response teams and the Stakeholders group (below) |
| `users:read` | `users.list`, `users.info` | Names instead of `U…` ids in the web UI; refusing to page a bot |
| `users:read.email` | `users.lookupByEmail` | Per-user MCP identity (#382): mapping a person to their Slack user by email |

**Optional scopes and what degrades without them.** The manifest grants them all.
If you remove one: without `pins:write` the dashboard isn't pinned (it still posts
and updates); without `usergroups:read` a linked team has an empty roster; without
`usergroups:write` the Home-tab stakeholder button keeps a local opt-in list;
without `users:read` the web UI shows raw `U…` ids. Without `users:read.email`,
per-user MCP sign-in (#382) refuses everyone, because nobody can be matched to a
Slack user (bot tokens are unaffected).

`test/slackManifest.test.ts` scans `src/` for Slack Web API calls and handled
events and fails if the manifest is missing a scope or subscription the code
needs (or grants one it doesn't), so a new Slack call means updating the template
in the same PR.

#### Linked response teams (optional)

The **Teams** page and the stakeholder auto-invite read Slack **user groups**
(`usergroups:read`); the Home-tab stakeholder button manages the Stakeholders
group directly (`usergroups:write`). Both scopes are in the manifest. Display names
are cached durably in the `slack_users` table (from `users.list`), so a departed
user still resolves on historical incidents. On Slack's **free plan** user groups
are deactivated (`no_such_subteam`); the app then falls back to member lists
managed on the web **Teams** page, so on-call and stakeholder invites still work
without a paid plan.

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
# Per-user MCP sign-in through Claude (see "MCP connector: per-user sign-in"):
npx wrangler secret put MCP_EMA_ISSUER --env test
npx wrangler secret put MCP_ALLOWED_EMAIL_DOMAIN --env test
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

## MCP connector: per-user sign-in through Claude (optional)

People can also use the connector from Claude as themselves (#382). Claude's
Enterprise Managed Auth sends a signed identity assertion for the person. The
worker checks it, matches the email to a Slack user, and issues a one-hour
access token. Actions are then credited to that person: `<@them> (via Claude)` in
Slack and the timeline, and `claude:<Slack id>` in the audit log. Agent tokens
keep working alongside, unchanged.

It is off until both settings are present. They're kept out of the repo, so set
them as secrets:

| Setting | Value |
|---|---|
| `MCP_EMA_ISSUER` | The Claude organization's assertion issuer, `https://identity.anthropic.com/issuers/<id>`, from Claude's connector admin settings. Only Claude issuers are accepted. |
| `MCP_ALLOWED_EMAIL_DOMAIN` | The one email domain allowed to sign in, for example `example.com`. Subdomains don't count. |

1. Apply migrations (`0048_mcp_user_auth.sql` creates the token and replay tables).
2. Make sure the Slack app has `users:read.email` (it's in the manifest; reinstall
   the app if you added it later).
3. Set both secrets, then deploy.
4. In Claude's admin settings, add the connector with the server's `/mcp` URL and
   choose Enterprise Managed Auth. Claude finds the token endpoint itself from
   `/.well-known/oauth-protected-resource` and
   `/.well-known/oauth-authorization-server`.
   The authorization server metadata also advertises
   `authorization_endpoint` (`/oauth/authorize`) and `response_types_supported`,
   which Claude's discovery needs. There is no interactive sign-in:
   `/oauth/authorize` always answers `400 access_denied` and never redirects,
   and `/oauth/token` accepts only the jwt-bearer grant. Claude caches discovery
   for about five minutes, so allow that long after setting the secrets or
   deploying a metadata change before testing the connection.

What is refused: an assertion from another issuer, a bad signature, anything
signed with other than RS256 or ES256, the wrong audience, `client_id` or
resource, an expired or reused assertion (each `jti` is accepted once), and no
email, an email outside the domain, an unverified email, or an email with no
active, human Slack user in this workspace. If Slack can't be reached, the
request is refused too. Each issue and refusal is audited
(`mcp_user_token.issue` / `mcp_user_token.refuse`). Removing someone from Slack
stops new sign-ins at once; a token already issued lasts at most an hour.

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
| `GET /api/practice/home/:userId` | none | The last App Home view published for that Slack user, `{blocks, drills_only, published_at}` (#552). Captured only on the test env, since Slack can't read a Home tab back; `404` before the first one |

Any request (Slack-signed ones included) can run in drills-only mode on the
test env by sending `x-practice-drills-only: 1` and the token in
`x-practice-token`. It's ignored everywhere else. See `docs/E2E.md`.

Errors: `401 unauthorized` (missing/wrong token), `400 invalid_persona` (lists
the valid set), `404 not_found` (unknown incident). Responses never echo the
token. Status-page actions and Slack-interaction emulation are out of scope.

## Drills (practice and E2E incidents)

An incident is a **drill** when it's declared through the practice API, or when
its name starts with `[E2E]` or `[DRILL]` (use this prefix for persona runs
through real Slack). Drills run through the real engine and Slack channel, but
they're left out of Insights, reports (and the CSV), history and follow-ups.

### Channel names (`CHANNEL_NAME_PATTERN`)

Incident channels are named `inc-<number>` by default (`inc-42`, `inc-42-drill`).
To change that, set the var `CHANNEL_NAME_PATTERN` in the env's `vars` in
`wrangler.jsonc` and deploy (#618). Placeholders:

| Placeholder | Becomes |
|---|---|
| `{number}` | the incident number (`42` for INC-42) |
| `{date}` | the UTC date the incident was raised, `yyyy-mm-dd` |

Everything else is fixed text, and the placeholders work in any order. For example
`"eng-incident-{date}-{number}"` gives `eng-incident-2026-12-24-42`,
`"eng-incident-{number}-{date}"` gives `eng-incident-42-2026-12-24`, and
`"incident-{number}"` gives `incident-42`.

- Lowercase letters, digits, `-` and `_` only, at least one placeholder, and short
  enough to leave room for `-drill` within Slack's 80 characters. A pattern that
  breaks these is ignored (the default is used, and the Worker logs why).
- A drill always ends in `-drill`.
- If a name is taken (a pattern without `{number}`), `-2`, `-3`… is added.
- Only new channels use it; existing channels keep their names. Everything finds
  an incident by its stored channel id, never by the name.

### Drills-only mode (`DRILLS_ONLY`)

For a workspace where nothing real should be handled yet, set the var
`DRILLS_ONLY` to `"true"` (production has it on while it shares the test
account, #100). With it on:

- **Real incidents are refused** wherever they'd be opened: `/incident`, an
  @mention "declare", the Home-tab button, the web form, MCP `raise_incident` and
  alert promotion. People are told: "This workspace is set up for drills only.
  Start a drill with `/drill <title>`." The web form's "This is a drill" box is
  ticked and locked.
- **`/drill` replaces `/incident`.** Generate the manifest with `--drills-only`:
  it registers only `/drill` and drops `usergroups:read` and `usergroups:write`.
  `/drill <title>` (or `/drill start <title>`) starts a drill, `/drill page` pages
  the drill on-call, and `/drill update | status | resolve | escalate | route`
  work in a drill's channel. `/drill request` and `/drill help` work anywhere. A
  leftover `/incident` answers with the pointer to `/drill`.
- **No alerts come in:** `POST /api/alerts` and `/api/alerts/zendesk` check the
  signature, then answer `403 {"error":"drills_only"}` and store nothing. The
  partner-status poll is skipped. The Twilio webhooks stay on: no real alert can
  exist, so they can only acknowledge a drill page by text or call.
- **No real Slack group is touched:** the Home-tab stakeholder button is hidden,
  and real teams are never invited (drills only invite the drill teams).
- **Signposting:** "Drill mode: nothing here is real" on the Home tab, the drill
  modal, the web header and `/drill help`.

`users:read.email` stays in the drills-only manifest: only per-user MCP sign-in
(#382) uses it, and that is off until `MCP_EMA_ISSUER` and
`MCP_ALLOWED_EMAIL_DOMAIN` are set. Leave the other integrations unset too:
`TEAM_*_USERGROUP`, `ONCALL_ALERT_SECRET`, `ZENDESK_WEBHOOK_SECRET`,
`STATUSPAGE_*`, `JIRA_*`, `PARTNER_STATUS_FEEDS`. Twilio is only needed for
drill pages by text or call.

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
