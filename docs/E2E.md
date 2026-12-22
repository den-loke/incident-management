# End-to-end tests in real Slack (L1 harness)

`scripts/e2e/` drives mock incidents against the **test** deployment and the test
Slack workspace, acting as real people (personas). Unit tests (`npm test`) stay
offline. This harness is the opposite: it uses real Slack and the real worker.

## How it works

- **Personas** (manager, engineer, support) are real users in the test workspace.
  Each acts through its own Slack user token, so Slack delivers real events
  (messages, @mentions, reactions) to the app.
- **Button clicks and slash commands** can't be performed with a user token, so
  the harness sends them as `block_actions` and slash-command requests signed
  with the app's signing secret, exactly as Slack would. Buttons that open a
  modal can't be tested this way, because there's no real `trigger_id`.
- **Web APIs** that need a dashboard session (on-call, MCP agents) are called
  with a session cookie signed by the same signing secret the worker uses after
  Sign in with Slack. The harness can do this only because it holds the test
  app's signing secret.
- **Assertions** read incident state from the test-only practice API
  (`GET /api/practice/incidents/:id`) and the channel history.
- **Every incident is a drill**: names start with `[E2E] <runId>`, so they stay
  out of analytics. `--purge` cleans them up after the run.
- Scenarios run one after another, because they share the personas and the
  declare channel.

## Scenarios

| id | What it covers |
|---|---|
| `sev1-lifecycle` | Declare by message, both leads claimed, severity via @mention, update via @mention, resolve request, requester's own confirm refused, other person confirms |
| `slash-update` | `/incident update` and `/incident status` from the incident channel |
| `ask-the-bot` | A stakeholder @mentions the bot and gets a status answer |
| `severity-flip` | Severity SEV3 → SEV1 by @mention, and the pinned dashboard follows |
| `oncall-alert` | Signed alert: created with an external notice in the E2E channel, deduplicated, resolved on recovery (routed external, so nobody is paged) |
| `zendesk-to-incident` | Signed Zendesk webhook → alert → Support clicks Create incident → ticket solved resolves the alert |
| `mcp-raise` | Engineer mints an MCP agent token, the agent raises an incident, the token is revoked and stops working |
| `partner-outage` | A partner status page reports a major outage (simulated with `POST /api/practice/partners/status`, same path as the cron poll): one external notice, Support clicks Create incident, the incident opens on the external path at SEV2, recovery closes the alert |
| `maintenance` | Manager schedules a short window; the 1-minute cron activates it, then completes it (about 3 minutes) |
| `app-home` | Opens the App Home tab with a signed `app_home_opened` event and checks what the app published, through the test-only capture `GET /api/practice/home/:userId`. **Normal mode:** Declare incident, Recent incidents and the stakeholder button, and no drills listed. **Drills-only mode:** the drill-mode notice, Start a drill, and the open drill under Recent drills, with no stakeholder button. Also checks that `/drill help` works and `/incident` is refused. Drills-only is switched on per request (see below) |

## Running it

```bash
export E2E_CHANNEL_ID=C…                      # a channel the bot is in
export SLACK_PERSONA_MANAGER_TOKEN=xoxp-…     # one user token per persona
export SLACK_PERSONA_ENGINEER_TOKEN=xoxp-…
export SLACK_PERSONA_SUPPORT_TOKEN=xoxp-…
export SLACK_APP_BOT_TOKEN=xoxb-…             # only used to look up the bot's user id
export SLACK_SIGNING_SECRET=…                 # the test app's signing secret
export PRACTICE_API_TOKEN=…                   # or PRACTICE_API_TOKEN_FILE=/path
export ONCALL_ALERT_SECRET=…                  # optional; oncall-alert fails without it
export ZENDESK_WEBHOOK_SECRET=…               # optional; zendesk-to-incident fails without it
# optional: E2E_BASE_URL (defaults to the test worker), E2E_REPORT_DIR

npm run e2e                                  # all scenarios
npm run e2e -- --only sev1-lifecycle         # one scenario
npm run e2e -- --purge                       # purge drill incidents afterwards
npm run e2e -- --retry                       # retry a failure once under its own run id (<run>-r2); a pass on retry is marked flaky
npm run e2e:nightly                          # --purge-before --retry (what the nightly run uses)
```

Each run writes `e2e-<runId>.md` (a pass/fail table plus a step-by-step
timeline with incident links) and a `.json` alongside it, then exits non-zero if
anything failed.

Persona user tokens come from a separate Slack app with user scopes
`chat:write`, `reactions:write`, `channels:read`, `channels:history`,
`channels:write` (to join) and `users:read`. Never add `openid`, `email` or
`profile` to that app: mixing them with normal scopes breaks installs.

## Nightly run

The factory runs the suite every night against the test env, from a scheduled
cloud session that already holds the persona tokens and secrets. Nothing runs
in GitHub Actions: this repo is public, so Slack and worker secrets stay out of
its settings.

1. `npm run e2e:nightly`. Its `--purge-before` purges earlier unkept/expired
   drills first, leaving future keeps in place, then runs every scenario and
   retries a failure once. Passing scenarios are cleaned up at the end; failed
   scenarios remain for inspection. A pass on retry is reported as flaky, not filed.
2. `node scripts/e2e/file-issues.ts <report.json> --report-url <link>` files
   each real failure as an `e2e` issue titled `E2E failure: <scenario id>`. The
   issue has the steps, expected vs actual, and web and Slack links for the
   incidents. If that issue is already open, it adds a comment instead of a
   duplicate. `--dry-run` prints what it would file.
3. The report is kept with the factory's project files.

## Keeping a drill for inspection

Exploratory runs can retain selected drill incidents across nightly cleanup with
`keepDrills(cfg, ids, days?)` from `scripts/e2e/app.ts`:

```ts
import { keepDrills } from "./app.ts";

await keepDrills(cfg, ["INC-123", "INC-124"]); // seven days from now (UTC)
await keepDrills(cfg, ["INC-123"], 14);        // reset expiry to fourteen days from now
```

The helper calls `POST /api/practice/drills/keep` with
`{"ids":["INC-123"],"days":7}` using the same practice bearer token. This route
is disabled outside the test deployment. `days` defaults to 7 and must be an
integer from 1–30. Repeating a request resets (rather than extends) expiry.
The response includes `kept`, the ISO UTC `keep_until`, `unknown_ids`, and
`non_drill_ids`; duplicate IDs count once, and real incidents are never changed.
An empty ID list is a no-op; malformed IDs/days return HTTP 400.

No-ID purge (including nightly `--purge-before` and `--purge`) skips drills whose
`keep_until` is in the future. Null, expired, and exactly-now keeps are purged
normally. Explicit-ID `purgeDrills(cfg, ids)` still removes kept drills early,
so a scenario that retains its drills must also opt out of the runner's default
passing-scenario cleanup using `--keep`. That flag alone only skips end-of-run
cleanup; call `keepDrills` to protect drills from subsequent nightly runs.
Slack channels are left intact while the drill is kept. The nullable
`incidents.keep_until` column requires migration `0026_incident_keep_until.sql`.

## Drills-only mode in E2E

The test Worker runs with `DRILLS_ONLY` off, because everyone shares it. A
scenario that needs drills-only mode (`app-home`) sends two headers on that one
request:
- `x-practice-drills-only: 1`;
- `x-practice-token: <PRACTICE_API_TOKEN>`.

The `drillsOnlyHeaders(cfg)` helper in `scripts/e2e/app.ts` adds them. The Worker
honours them only when `DEPLOYMENT_ENV` is `test` and the token matches, the same
gate as the practice API, so production can't be switched this way. A separate
Token header is used because Slack-signed requests have no Authorization header
to carry the practice token.

This avoids a second test Worker, with its own D1, Slack app and URLs, just to
flip one flag.

## Adding a scenario

Add a file under `scripts/e2e/scenarios/` that exports a `Scenario`, and register
it in `SCENARIOS` in `scripts/e2e/run.ts`. Wrap each user-visible step in
`ctx.step(...)` so it shows up in the timeline, declare with `declareViaSlack`
so it's a drill, and assert with `check` and `waitFor`.

## Calling Slack from a scenario

Use the helpers in `scripts/e2e/slack.ts` rather than raw `fetch`:

- `slackCall(token, method, params)` form-encodes the body when every param is a
  string, number or boolean, and sends JSON only when a param is nested (such
  as `blocks`). Some read methods (`pins.list`, `conversations.info`) reject a
  JSON body with `invalid_arguments` even when the token has the scope.
- `pins(token, channel)` returns the pinned items. The pinned incident card
  shows the role holders, which the practice API doesn't return.
- `channelInfo(token, channel)` returns the channel's name, archived flag,
  topic and purpose.

`SlackActor` has the same `pins(channel)` and `channelInfo(channel)` methods,
alongside `history` and `replies`.
