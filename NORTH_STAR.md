# North Star

The single source of intent for this project. Read this first, then
[`ROADMAP.md`](ROADMAP.md) for the ordered feature list and
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for *how* it's built. This file is
for **goal-driven development**: a session (human or agent loop) should be able to
read it and know what to build next and what must never be broken.

## The goal

A **reliable, serverless, single-tenant incident-management tool** — an
opinionated, hard-coded alternative to incident.io for one team / one Slack
workspace. Slack-first, with a web mirror. It should "just work when we depend on
it": incidents are long-lived, timer-driven, stateful processes, so correctness and
durability beat features.

## Invariants (do NOT violate — these are decisions, not preferences)

1. **Single-tenant, works with no setup.** The tool works fully with no setup. A
   few optional settings may exist, each with a sensible default, and nobody has
   to visit them to use it (today: the severity definitions, #383, and the
   affected regions and status-page components lists, #465, and the deploy-time
   drills-only flag, #547, off by default, and the channel name pattern var,
   #618, default `inc-{number}`). Fields,
   severities, roles, workflows, templates and checklists stay hard-coded: no
   builders, no per-tenant tables. Configurability is incident.io SaaS thinking
   that does not apply.
2. **Serverless Cloudflare stack.** Workers + Durable Objects (one per incident,
   owns the 15-min alarm) + D1 (source of truth) + cron triggers. No always-on
   process; time-driven work is cron-driven, never a live timer.
3. **Internal status page only.** Statuspage.io is the external *mirror*, never
   replaced. A public/branded customer status page is OUT of scope.
4. **Two claimable roles**: Engineering Lead (fix + technical calls) and Customer
   Support Lead (comms + owns severity). No separate Incident Lead. A
   **Support-led** incident (partner outage or minor, at SEV3) has the Customer
   Support Lead only; SEV1 and SEV2 are always a **Full response** with both roles.
5. **Resolve is joint sign-off**: Eng requests → a *different* person confirms.
   Two-person flows enforce only confirmer≠requester — never hard-require an
   unclaimed role (deadlock). The one exception is **force close** (#557), for
   accidental triggers: one person, a required reason, lowest severity only,
   logged as force closed, left out of metrics, no post-mortem, no undo.
6. **Internal AI summaries stay automatic.** The only human 👍 gate is the
   outbound-to-customers (Statuspage) hop.
7. **UI is vanilla black/white ShadCN, borderless — no side borders, ever.**
8. **Named wrangler envs don't inherit** top-level config — repeat
   durable_objects/assets/migrations/triggers/vars per env. Non-secret config is a
   `var`; only real credentials are secrets.
9. **Helpful when wanted, out of the way when not.** Someone woken at 3am just
   wants to jump on and fix it. Responders never have to use the tool to work an
   incident: they talk, investigate and fix the way they already do, and the
   record, timers, topic and automations keep running in the background. It
   listens to the channel and does the bookkeeping for them, so the timeline,
   summaries and post-mortem draft are ready at the end instead of being written
   up afterwards. The only steps that need a person are escalating (paging
   someone), the joint resolve, and approving what customers see. Everything else
   (summaries, catch-ups, answers, suggestions) is help on request; reminders and
   nudges stay short, and ignoring them never blocks anything. Never add a
   required field, mandatory step or blocking prompt that stands between a
   responder and the fix.

## Current state (update as you ship)

- **Deployed test env** live on LOKE Cloudflare:
  `https://incident-management-test.lokeglobal.workers.dev` — real D1, cron
  registered, Slack app wired, Events URL verified, channel creation confirmed.
- **Shipped to main**: Slack incident engine, OIDC + React/ShadCN web UI, web
  incident management, post-mortems, reporting, claimable roles, joint-resolve,
  Jira export, severity (SEV1/2/3 by default, or P0–P3 / P1–P4 via one deploy variable), Slack↔web deep links, reaction accept/reject,
  sequential INC-<n> ids, Slack App Home tab + stakeholder subscriptions,
  `/incident` slash commands, and an **incident-controls panel** (all actions —
  update / status / escalate / severity / request-resolve — as Slack buttons +
  modals; slash commands optional).
- **On-call** (epic, see [`docs/SPEC_ONCALL.md`](docs/SPEC_ONCALL.md)): slices
  1 (rotation + shift-gen cron), 2 (HTTP alert ingestion), 3 (escalation ladder +
  sweep cron + Slack notifier + ack), 4 (Twilio SMS/voice paging behind the
  `Notifier` interface + phone-ack webhooks, config-gated on `ONCALL_TWILIO_*`; the
  same ladder pages Engineering once when a SEV1/SEV2 partner or minor incident still
  has no Engineering Lead after its window, #368),
  5 (alert→incident bridge — Create-incident button posts a back-link into the
  alert channel + `/incident escalate` out-of-band paging), 6 (web On-call
  section — `GET /api/oncall` + who's-on/rotation/open-alerts UI with
  ack/create-incident/override buttons reusing the Slack action functions),
  7 (docs — ARCHITECTURE §13 overview + env table, on-call moved to Shipped in
  `ROADMAP.md`) **done — the on-call epic is COMPLETE.**
- **Feature request board** at `/requests` (+ `/incident request <idea>`): submit,
  upvote once each, Engineering sets status. Sign-in only. See `ROADMAP.md`.

## Next goal (the frontier)

The on-call epic and the **incident action buttons in Slack** are both **done**.
On 2026-09-03 Den reviewed the incident.io sidebar and set a fresh batch of
directions (full detail in `ROADMAP.md` → "Next (from incident.io sidebar review)").
Through-line unchanged: single-tenant, hard-coded, Slack-native — several of these
collapse incident.io config screens into "point at a Slack group" or "one fixed
shape". Rough value order:

- **Conversational control — @-mention the bot** — **✅ DONE** (`src/incidents/intent.ts`:
  intent classifier + `applyIntent`; `@bot update please`/`set status …`/`this is sev1`/
  `escalate to @x`/`summary?`/`resolve` dispatched through the shared command functions;
  new on-demand DO `summarize` command; unknown → help reply).
- **Escalating to a person is tracked** (#279) — **✅ DONE** (`src/incidents/escalate.ts`):
  the channel only says "escalated" when the DM landed; the target joining, posting or
  claiming a role is shown as an acknowledgement; if nobody answers within the severity's
  window (SEV1 5 min, SEV2 10, SEV3 15) the 1-minute sweep posts one note naming who is on
  call next. Tracked through audit entries, no schema.
- **Routing paths: internal vs external incidents** — **✅ DONE** (`routing_path` on
  incidents, migration 0011; external = Support-Lead-only roles). **On-call is now
  gated by route too** — see alert routing.
- **Alert routing** — **✅ DONE**, incl. the **partner status-page monitor** (poll
  `PARTNER_STATUS_FEEDS` on the 1-min cron / every 5th min → non-operational partner
  emits a `route:"external"` alert → comms notice + Create-incident button, no page;
  an unchanged status stays quiet, a changed one is noted once in the open incident, #676;
  auto-resolves on recovery; `src/oncall/partnerMonitor.ts`). The whole alert-routing +
  upstream/partner story is now shipped.
- **Response teams = linked Slack user groups** — **✅ DONE** (`src/teams/service.ts`:
  Engineering + Support each link a Slack usergroup via `TEAM_*_USERGROUP` config,
  resolved via `usergroups.users.list`; `GET /api/teams` + web Teams section;
  read-only, membership managed in Slack — no CRUD. Replaces incident.io "Teams").
- **Scheduled maintenance** — **✅ DONE** (`maintenance_windows`, migration 0013;
  cron reconcile flips components to `under_maintenance` for the window then restores;
  web "Scheduled maintenance" section + `POST /api/maintenance`; no post-mortem).
  An incident that overlaps a window (or starts within an hour of one ending) shows
  "Maintenance in progress / Recent maintenance" on the pinned card and web page, and
  the answerer and post-mortem draft get the window as context (#286,
  `src/maintenance/overlap.ts`; read-only over the same table).
- **Attach an alert to an open incident** (#227) — **✅ DONE** (`src/oncall/attach.ts`,
  migration 0039): "Add to open incident" on an alert page lists the open incidents; a
  pick links the alert (no second incident), stops its paging, and its re-fires and
  recovery are noted in that incident. Web API only so far (`.../attach`), no web button.
- **Monitoring soak** (#280) — **✅ DONE** (`src/incidents/soak.ts`, migration 0038):
  "monitoring until 24h" sets a check-back time; update reminders pause until then,
  then one "Soak ended. Resolve, or extend?" prompt (Request resolve / Extend 24h).
  Shown on the pinned card and the web incident page.
- **Channel topic as live status** (#353) — **✅ DONE** (`topicText` in
  `src/incidents/dashboard.ts`): the incident channel's topic is one line of status,
  severity, leads, regions and the latest human update, set alongside the pinned card
  only when that line changes (never on the AI summary, since each topic change posts a
  line in the channel). Resolved links to the incident page.
- **Insights dashboards** — **✅ DONE** (`GET /api/insights` + `InsightsSection`:
  volume by severity/path, monthly opened/resolved trend, MTTR per bucket + overall,
  action-item backlog; monochrome bar charts, period selector).
- **Historical incidents + follow-up action status** — **✅ DONE** (`GET /api/followups`
  cross-incident action items + `GET /api/history` browsable past incidents with filters;
  web "Follow-ups & history" section; `src/reporting/followups.ts`).
- **Alerts: Zendesk webhook receiver** — **✅ DONE** (`POST /api/alerts/zendesk`,
  `src/oncall/zendesk.ts`: shared-secret `X-Signature` verify + Zendesk-payload→AlertInput
  adapter over the existing `ingestAlert`/`routeNewAlert` pipeline; setup docs in
  `docs/DEPLOY.md`. Webhook, not mail ingestion — one adapter, alert model unchanged).
- **On-call roster mgmt (engineering only)** — **✅ DONE** (web On-call section reframed
  as the Engineering roster: "(Engineering roster)" header, "Rotation & overrides"
  subheading, "Support is always-on — no rotation" note; label/clarity change, no logic —
  no support-rotation concept existed to remove).
- **MCP connector (analytics + live response)** — **✅ DONE** (`src/mcp/server.ts`:
  MCP-over-HTTP at `POST /mcp`, individually managed, revocable hashed agent tokens;
  `raise_incident`, `post_update`, `set_status` and `set_severity` record the
  authenticated agent in the audit log alongside read-only
  reporting tools. No MCP resolve/close tools are exposed; no SDK dependency).
  People can also sign in as themselves from Claude (Enterprise Managed Auth,
  `src/mcp/userAuth.ts`, #382): a verified assertion is matched by email to a Slack
  user and gets a one-hour token; actions are credited to the person.
- **Practice API (test env only)** — **✅ DONE** (`src/practice/api.ts`:
  `/api/practice/incidents/*` declare / inspect / update / channel message /
  two-persona resolve, fixed personas audited as `practice:<persona>`; fails closed
  unless `DEPLOYMENT_ENV=test` + `PRACTICE_API_TOKEN`; setup in `docs/DEPLOY.md`).
- **Post-incident flow (surface the fixed checklist)** — **✅ DONE**
  (`src/postmortem/postIncidentFlow.ts`: `buildPostIncidentFlow` derives the fixed
  checklist per incident — resolved → drafted → items captured → items filed → published;
  `GET /api/incidents/:id/post-incident-flow`; web Post-incident flow checklist. Read-only,
  no builder).
- **Escalations list + read-only escalation-path diagram** — **✅ DONE**
  (`src/oncall/escalationPath.ts`: `listEscalationEvents` cross-alert log +
  `buildEscalationPath` config-derived ladder; both folded into `GET /api/oncall` as
  `escalation_events` + `path`; web On-call **Escalations** list + read-only
  **Escalation path** diagram).
- Parked / likely out of scope: **Catalog** (multi-tenant tooling; our fixed component
  list covers it). Still deferred, own effort: the remaining emoji ✅/❌ producers (confirm-resolve, post-mortem publish and the Statuspage gate now use buttons, not reactions; on-call pages take ✅ as a quiet fallback to Ack), status-page fixture/preview route,
  Recall.ai, per-env custom domains, dedicated push app.

## How to work (the loop)

1. Pick the next unstarted item from **Next goal** above (or the top of
   `ROADMAP.md`).
2. Build it on a feature branch — **never commit straight to `main`'s working
   tree** (that caused a multi-session tangle once; a nested worktree's tests also
   double-collect against the shared D1, so keep worktrees out of the repo root or
   excluded in `vitest.config.ts`).
3. Match existing conventions: unique per-file test ids + `INSERT OR IGNORE` +
   scoped cleanup (tests in a file share one D1); injected-override fakes for
   Slack/OpenAI; migrations are idempotent + version-tracked. Web routes read
   request bodies through `Body` (`src/http/validate.ts`): a wrong-typed field
   is refused with a 400 naming the route's error code, never dropped or
   coerced (`test/architecture.test.ts` enforces it).
4. Green gate before PR: `npm --prefix web run build` + `npx tsc --noEmit` +
   `npx vitest run`.
5. Open a PR with `gh pr create --body-file`; keep the human's standing
   "keep merging and building" autonomy but flag anything that touches real
   accounts / is destructive.
6. Update **Current state** and **Next goal** here when a slice lands.
7. If the slice changes what users can see or do, update the public website
   (`site/`, see `.claude/skills/website/SKILL.md`) in the same PR.
