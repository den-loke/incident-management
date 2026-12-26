# Roadmap

The source-of-truth roadmap for the incident-management tool (not just tickets).
Ordered roughly by sequence, not priority. Architecture rationale lives in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Product stance: single-tenant, opinionated, hard-coded

This tool is **single-tenant** (one Slack workspace per deploy) and deliberately
**hard-codes the incident process**. incident.io is a multi-tenant SaaS, so most of
its surface area is *configurability* — builders and settings screens that let
thousands of teams each define their own process. We serve one team, so that entire
configuration layer collapses into opinionated defaults written in code.

**Deliberately hard-coded — we will NOT build a config layer for these:**
- **Custom fields** → fixed schema (`affected_services`, `severity`, `lead`, …).
- **Severities & statuses** → one fixed enum (`investigating → identified → fixing →
  resolved`, and a fixed severity scale of up to four ranks; a deploy variable picks
  SEV1–SEV3, P0–P3 or P1–P4 naming; the team can reword what each tier means on
  the optional Severity definitions page, #383, but not add or rename tiers).
- **Regions and components** → seeded lists the team may add to, rename, reorder
  and archive on the optional Regions and components page (#465). Ids never
  change and nothing is deleted.
- **Declare form** → one fixed form.
- **Workflows / automation** → hard-coded rules in the DO, not a trigger→action
  builder. (E.g. "on severity ≥ Major, prompt to update the status page.")
- **Incident roles** → a fixed *set* of two roles (Engineering Lead, Customer
  Support Lead), **claimable and transferable** via Slack buttons — no
  role-definition UI, but not statically assigned either (see Shipped).
- **Post-incident flow** → one fixed checklist, not a builder.
- **Postmortem template** → one fixed template (the one we already ship).
- **Status-page components & branding** → hard-coded to our product + our branding.

Recording this so it's a decision, not an oversight: these show up in a competitor
demo as "features," but for us they are one-line constants, not roadmap items.

**Also out of scope (decided):**
- **Public / branded customer-facing status page.** We keep only the internal
  status page. Statuspage.io remains the external mirror if/when its sink is built.

## Shipped
- ✅ **Feature request board** — #164. Upvoty-style board at `/requests`: anyone
  signed in submits a request, sees everyone's and upvotes once each (toggle);
  sort by votes or newest, filter by status. Fixed statuses (open, planned,
  in progress, done, declined) set by Engineering only; the author gets a Slack
  DM on change. `/incident request <idea>` adds one from Slack. Behind Slack
  sign-in like every page (not public to the internet). Migration `0027`.
- ✅ **Drill incidents (practice / E2E)** — `is_drill` on incidents (migration `0024`).
  Practice-API declares and names starting `[E2E]`/`[DRILL]` are drills: they run
  through the real engine but are excluded from Insights, reports/CSV, history and
  follow-ups. `POST /api/practice/drills/purge` (test env, practice token) archives
  drill channels and deletes drill rows. See `docs/DEPLOY.md` → Drills.
- ✅ **Drill mode with its own teams** — #317. `/incident drill <title>` or the Drill
  switch on the web declare form starts a `[DRILL]` incident in an `inc-<n>-drill`
  channel. A drill only involves the drill teams (Drill Engineering, Drill Support,
  Drill Stakeholders; app-managed on the Teams page, migration `0041`): real
  stakeholders, the real rotation and the on-call manager are never invited, paged
  or named, and nothing goes to Statuspage or Jira. `/incident drill page` runs the
  normal escalation ladder (Slack, SMS, voice) against Drill Engineering, taking
  turns in list order. See `docs/DEPLOY.md` → Drills.
- ✅ **Practice API for agent-driven practice runs (test env only)** — #81.
  `/api/practice/incidents/*` (`src/practice/api.ts`) lets an agent declare,
  inspect, update, talk in the channel and resolve (real two-person handshake)
  as one of four fixed personas (`incident_commander`, `engineer`, `support`,
  `customer_success`), each audited as `practice:<persona>`. Fails closed unless
  `DEPLOYMENT_ENV=test` and `PRACTICE_API_TOKEN` are both set; production never
  gets the token. Setup in `docs/DEPLOY.md`.
- ✅ **Cmd+K command palette (navigation + quick actions)** — a dependency-free
  ⌘K / Ctrl+K overlay (`web/src/components/CommandPalette.tsx`) matching the
  app router. Two tiers: **navigation** (every left-nav page from the
  `NAV` registry + dynamic "Go to INC-N" for each incident) and **quick actions**
  (Declare opens the shared declare modal directly; Post update / Change severity /
  Resolve on an open incident jump to that incident's detail page where the shared
  `IncidentActions` live). Fuzzy subsequence search, ↑/↓/↵/esc keys, grouped
  Actions/Incidents/Navigation. Declare was refactored into a controlled
  `DeclareIncidentDialog` so the header button and the palette drive ONE modal.
  Discoverable via a header "Search ⌘K" button. Fixed command set, no configurable
  palette (stance). Frontend-only — no server/D1 change; storybook screenshot-verified.
- ✅ **Cmd+K tier 3: Ask (#98)** — type a question in the palette and pick "Ask:" to
  get an answer from the incident data. `POST /api/ask` (`src/ask/service.ts`) runs
  `OPENAI_MODEL_FAST` with function calling over the **read-only** MCP tools only
  (report, insights, follow-ups, history, incident, timeline, post-mortem data; never
  `raise_incident` or any write tool), at most 4 model turns, and returns the answer
  with the tools it used and the incidents they touched (linked in the palette).
  **No daily cap** (Den, 2026-12-03: spend is controlled by the budget on the OpenAI
  API key). Model calls from Ask and the Slack bot (classifier, in-channel answers,
  auto-summary ticks, #176) are still counted per UTC day in D1 `ai_usage` for
  reporting, but nothing is blocked or falls back because of the count.
- ✅ **Full incident-channel conversation capture** — Den: "everything discussed in
  the incident channel should be captured." Previously plain chat was routed but
  NOT persisted (the DO's `message` handler no-op'd; only 15-min AI summaries made
  the timeline). Now migration `0021` adds `incident_messages` (ON DELETE CASCADE)
  — a unified transcript of human messages AND the bot's own posts. The DO persists
  every inbound human message and records each outbound post via `postAndRecord`.
  The post-mortem draft reads the FULL transcript (not just structured updates),
  and the incident-detail page shows a Conversation block. Fixes report-fidelity
  pain point #2. Slack stays the system of record; this is our durable mirror.
- ✅ **Jira create-from-incident + link-existing** — Jira was export-only (action
  items on post-mortem publish). Now the INCIDENT itself can get a Jira issue:
  `incident_external_links` (migration `0019`, generalises to other providers),
  `createJiraForIncident` (creates + links) and `linkExistingJira` (attach an
  existing key, idempotent via UNIQUE). Shares the `JIRA_*` config via a single
  `buildIssueTracker` seam. Session-gated `POST /api/incidents/:id/jira` +
  `.../jira/link` (audited); links surfaced on `/api/status` and as a Jira block in
  the incident-detail Properties rail. Zendesk OUTBOUND create is OUT OF SCOPE
  (Den): the natural flow is the reverse — a Zendesk ticket spawns an incident,
  already built inbound (webhook → alert → promote).
- ✅ **Stakeholder-waiting reminders** — build-brief pain point #1 (stakeholders left
  waiting). A cron sweep (piggybacks the existing 1-min tick, no new trigger) nudges
  the incident lead in the incident's Slack channel when an OPEN incident's
  `last_updated_at` goes stale past its severity threshold — SEV1/SEV2 15 min, SEV3
  60 min (hard-coded, Den). Lead = Customer Support Lead → Engineering Lead →
  @channel. Posting ANY update resets the clock (it's a prompt, not a nag);
  migration `0018` adds `last_reminded_at` so re-nudges fire at most once per
  threshold window, not every minute. No AI, no config surface.
  A **Monitoring soak** pauses them (#280, `src/incidents/soak.ts`): `/incident status
  monitoring until 24h: <note>` (or the same phrase to the bot, or as the Change status modal's note) records a check-back
  time (`monitoring_until`, migration `0038`). Until then no update reminders go out;
  at that time the sweep posts one "Soak ended. Resolve, or extend?" prompt with
  Request resolve (the existing two-person resolve) and Extend 24h. The pinned card and
  the web page show "Monitoring until <time>". Leaving Monitoring ends the soak. Fixed
  shape: 5 minutes to 7 days, extension always 24 hours.
- ✅ **MCP per-incident tools** — the MCP connector was analytics-first (aggregates
  only). Added three read-only per-incident tools — `get_incident` (detail + timeline
  + derived durations in seconds), `get_incident_timeline` (just the narrative), and
  `get_draft_report_data` (detail + timeline + post-mortem, for an agent asked to
  write up a report). Backed by a reusable `src/incidents/read.ts`. Serves report
  accuracy: an agent can now drill into ONE incident, not just query aggregates.
- ✅ **Codified decision flow** — LOKE's real classification/routing criteria (from
  Den), hard-coded in `src/incidents/decisionFlow.ts` as the single source of truth:
  severity SEV1/2/3 (with include + "not:" guards), internal-vs-external routing
  (page vs communicate), mid-incident escalation triggers, and the external-comms
  threshold. Surfaced two ways so they can't drift: a read-only `/decision-guide` web
  page and inline context guidance in the Slack declare modal. `GET /api/decision-flow`
  is session-gated. Hard-coded, not a builder (stance).
- ✅ **Audit log (PCI)** — append-only `audit_log` table (migration `0017`) recording
  who-did-what-when for state-changing actions. A best-effort `recordAudit` helper
  (never throws — an audit failure must not fail the audited action) is called at the
  web-API boundary, where the actor is known: declare / severity / update /
  resolve-request / resolve-confirm, attributed to `web:<user>`. Session-gated
  `GET /api/audit` + a nav Audit page (actor names resolved, human action labels,
  target id, source badge). One of the two PCI drivers from the build brief (SSO is
  the other, still blocked on IdP). Slack actions (buttons, modals, slash commands,
  @-mentions, ✅/❌ reactions) are audited as `slack:<user>`, and system actions
  (alert create/auto-resolve, on-call pages, maintenance start/finish, stakeholder
  reminders, automatic summaries, shift generation) as `system:<component>`, with
  no schema change (#96). Web maintenance cancels, on-call overrides and roster
  edits, web alert ack/promote, post-mortem draft saves and follow-up changes are
  audited too (#390).
- ✅ **Structured post-incident editor** — the post-mortem editor was already
  sectioned (Summary / Impact / Root cause / Contributing factors + action items);
  added per-section static help text, an embedded read-only incident timeline under
  Summary, and action-item guidance — incident.io's "structured editor with
  per-section guidance" shape, hard-coded (no section builder). NOTE: reshaping the
  DB-backed section SET to incident.io's exact names (Contributors / Mitigators /
  Learnings-and-risks) is deferred — it would churn the schema, the AI drafter
  contract, and Jira/Insights, so it's a separate decision, not this editor upgrade.
- ✅ **Notification delivery status** — migration `0016` adds `delivery_status`
  (delivered / failed / pending) to `oncall_escalations`. The notifier previously
  fired-and-forgot — a failed Slack post produced no row, a failed Twilio hop was
  swallowed; now every attempt RECORDS its outcome (a failed send persists a
  `failed` row and the ladder still advances). Surfaced in the escalation timeline
  (Delivered / Failed) and the open-alert trail. The one true new-data gap from
  the screenshots.
- ✅ **Escalation timeline view** — the On-call Escalations surface was a flat
  one-line-per-event log; now a vertical timeline grouped by alert: "Paged level 1"
  → "Escalated to level 2 — no ack in time", with "N later…" gap markers
  (minutes-scale) and per-level channel + ack attribution (who, and time-to-ack).
  Presentation over the escalation events we already store; the ladder itself stays
  hard-coded (see the read-only Escalation-path diagram). Per-notification delivery
  status (Delivered/Failed) is a separate data gap, still open.
- ✅ **Rich incident-detail page** — the detail route was a bare incident card;
  now a two-column layout: an Activity timeline (with "N later…" gap markers for
  quiet stretches) beside a Properties rail — Timestamps (Declared / Identified /
  Resolved / Last updated), a Durations block (incident duration, time-to-identify,
  time-to-resolve, derived from the 0015 lifecycle stamps), Roles with initials
  chips, and a Slack-channel link. Serves report-accuracy (pain point #2) by
  surfacing structured data. Presentation over data we already capture.
- ✅ **Incident lifecycle timestamps** — migration `0015` adds `identified_at` /
  `closed_at` / `last_updated_at`, stamped on the status write path
  (`internalSink`). Insights + reporting now compute **real MTTA**
  (created→identified) instead of the "first update after opening" proxy.
  Unblocks the rich incident-detail page (durations block) and stakeholder-waiting
  reminders (`last_updated_at`).
- ✅ **Incident engine** — declare / update / resolve via Slack; one Durable Object
  per incident; 15-min alarm → OpenAI summary → progress-update loop.
- ✅ **Resolve-from-Slack** wiring.
- ✅ **Web UI (read-only status page)** — Slack OIDC auth (`team_id` allow-list,
  signed-cookie session) + React/ShadCN status page rendering components + incident
  timeline from D1 via `GET /api/status`. Two-env deploy config (`test` /
  `production`).
- ✅ **Multi-page web UI** — the SPA was one long scroll; split into a persistent
  left-nav shell (`AppShell`) + client-side path routing (React Router in history
  mode behind `src/lib/router.tsx`; the Worker's SPA asset fallback serves deep
  links; legacy `#/x` and `/?incident=INC-n` links redirect) across the pages: **Status,
  Incidents (list → `/incidents/:id` detail), On-call, Maintenance, Follow-ups,
  Insights, Teams**. Simpler than incident.io — no Settings pages (config is
  hard-coded, per stance). Existing sections reused unchanged; shared incident card
  extracted to `src/components/incidentUi.tsx`.
- ✅ **Web-based incident management** — declare / post update / resolve / edit
  component status from the dashboard via `POST /api/incidents*`, driving the **same
  Incident DO command API** Slack uses, so Slack and web stay in sync (shared
  `src/incidents/commands.ts`).
- ✅ **Post-mortems** — auto-drafted on resolve (OpenAI JSON-mode over the Slack
  channel + D1 timeline), human-editable/regenerate/publish in the web UI, action
  items with toggle. `migrations/0003`, `PostmortemStore`, session-gated API. Never
  auto-published; never overwrites a published doc.
- ✅ **Reporting** — aggregate metrics over a period: opened/resolved/open-now,
  MTTR (open→resolved), MTTA proxy (open→first update after opening; no explicit ack
  event yet), open action-item backlog. `GET /api/reports?period=…&format=csv`
  (JSON + CSV export) + a reporting panel in the web UI. (Per-component counts and a
  scheduled digest deliberately omitted — see notes below.)
- ✅ **Incident roles (claimable + transferable)** — two roles, **Engineering Lead**
  (fix + technical calls + escalation) and **Customer Support Lead** (comms + owns
  severity, informed by ticket volume). Claimed via Slack buttons (a new
  `/slack/interactivity` endpoint), one holder per role, claiming transfers.
  `migrations/0004`, shown on the incident card.
- ✅ **Joint sign-off resolve** — resolving is a two-person handshake: someone
  requests (Eng Lead typically), a **different** person confirms (Support Lead
  typically), and the confirm performs the real resolve + post-mortem draft.
  `migrations/0005`. Confirmer ≠ requester enforced; Support Lead is the intended
  confirmer but not hard-required (avoids deadlock if unclaimed).
- ✅ **Slack interactivity endpoint** — `/slack/interactivity` (signed
  `block_actions`), the surface roles + joint-resolve buttons use and on-call will
  reuse.
- ✅ **Jira integration (action-item export)** — on post-mortem publish, action items
  export to Jira issues behind a swappable `IssueTracker` (no-op when unconfigured).
- ✅ **Severity model** — fixed SEV1/2/3 scale, set at declare, changeable during the
  incident (timeline event), owned by the Customer Support Lead.
- ✅ **On-call** *(the one large epic — see [`docs/SPEC_ONCALL.md`](docs/SPEC_ONCALL.md)
  and ARCHITECTURE §13)* — minimal, opinionated, single-team on-call:
  - **Rotation** — one weekly shape (Mon 10:00 `ONCALL_TZ` changeover, round-robin),
    shifts materialised ahead by a daily cron; click **overrides**.
  - **Alert ingestion** — `POST /api/alerts` (HMAC), dedup-by-key + auto-resolve on recovery.
  - **Escalation ladder** — L0 primary → L1 next responder + `@manager` → L2 `@channel`,
    cron-driven timeout (`sweepEscalations`), any user acks to stop it.
  - **Notifiers** — Slack always on; **Twilio SMS/voice** optional behind a `Notifier`
    abstraction (config-gated), with SMS `Y`/voice press-1 phone ack.
  - **Alert → incident bridge** — Create-incident button (Slack + web) + `/incident escalate`.
  - **Attach an alert to an open incident** (#227) — "Add to open incident" on the alert
    page; the alert stops paging and its re-fires and recovery are noted in that incident.
  - **Web On-call section** — who's on now/next, rotation, open alerts with escalation
    trail, and Ack / Create-incident / Override buttons.

## Next (from incident.io sidebar review — 2026-09-03)

Den walked the incident.io left-nav (screenshots) and mapped each section to what we
actually want. The through-line stays our stance: **single-tenant, hard-coded,
Slack-native** — several of these deliberately collapse incident.io's config screens
into "point at a Slack group" or "one opinionated shape".

**Full sidebar → our disposition** (incident.io nav item → what we do):

| incident.io nav | Our disposition |
|---|---|
| **Teams** (Engineering, Support, …) | **✅ Shipped** — linked Slack user groups (config), with an app-managed fallback list only when no group is usable (below). |
| On-call › **Alerts** | Have `POST /api/alerts`; **✅ Zendesk webhook receiver** `POST /api/alerts/zendesk` added (below). |
| On-call › **Alert routing** | **New** — route inbound alerts; **partner status-page monitor** is the killer case (below). |
| On-call › **Escalations** | **✅ Shipped** — cross-alert escalations list over `oncall_escalations` (below). |
| On-call › **Escalation paths** | **✅ Shipped** — read-only annotated ladder diagram (no builder; below). |
| On-call › **Schedules** | **Shipped** — the rotation + overrides. |
| On-call › **Maintenance** | **✅ Shipped** — scheduled maintenance windows (below). |
| On-call › **Pay calculator** | **Out of scope** — on-call compensation calc; not our concern. |
| Response › **Incidents** | **Shipped** — the incident engine + web/Slack management. |
| Response › **Post-incident flow** | **✅ Shipped** — read-only view of the hard-coded checklist (below). |
| Response › **Follow-ups** | **✅ Shipped** — cross-incident action-item view + incident history (below). |
| Response › **Post-mortems** | **Shipped** — auto-draft + edit/publish + Jira export. |
| **Status pages** | Internal page **shipped**; public/branded **out of scope**; Statuspage mirror **shipped** behind the 👍 gate (#94). |
| **Nexus › Catalog** | **Parked / likely out of scope** — multi-tenant service-catalog tooling. |
| **Insights** | **✅ Shipped** — dashboards on `/api/insights`; also exposed read-only over **MCP** (`POST /mcp`, below). |

Detail on the real gaps:

- **Response teams = linked Slack user groups (NOT a team-management UI).** *Small.* **✅ SHIPPED.**
  Three fixed teams (Engineering, Customer Support, **Stakeholders**) each **link a Slack
  user group** via a config var (`TEAM_ENGINEERING_USERGROUP` / `TEAM_SUPPORT_USERGROUP` /
  `TEAM_STAKEHOLDERS_USERGROUP` — the `S…` usergroup ids); membership is managed **in Slack**,
  resolved on demand via `usergroups.users.list` (`src/teams/service.ts`). The **Stakeholders**
  group's members are auto-invited to every new incident channel, **unioned + de-duped** with
  the Home-tab opt-in list (`incident_stakeholders`). Read-only `GET /api/teams` (returns the
  three teams **plus** the opt-in stakeholder list) + a web **Teams** page listing response
  teams and opted-in stakeholders. *Replaces incident.io "Teams".*
  **Fallback (free Slack plans):** Slack's free plan deactivates user groups, and
  `usergroups.users.list` then returns `no_such_subteam`. When a team's group is unset or
  gone, the team resolves from an **app-managed list** instead (`team_members`, migration
  0022, for Engineering/Support; the existing opt-in list for Stakeholders), editable on the
  Teams page via `POST/DELETE /api/teams/:key/members` (audited). A readable Slack group
  always wins and edits are refused (409) while it does; a transient Slack error never swaps
  in the app list. This is a deliberate, narrow exception to "no team-management UI".

- **Routing paths: internal vs external incidents.** *Medium — a real capability.* **✅ SHIPPED.**
  Two fixed incident shapes chosen at declare (`routing_path` on `incidents`, migration
  0011; default `internal`). **external** (upstream/partner, e.g. a POS vendor is down):
  we mostly communicate — the roles panel offers **Customer Support Lead only**, no
  Engineering Lead. **internal**: full shape (both roles). Selectable in the Slack
  declare modal, the web declare form, and `POST /api/incidents` (`routing_path`); shown
  as a badge on the incident card. Roles panel gating via `rolesForPath()`. Hard-coded
  set — not a routing-rule builder. (On-call engagement per path + alert-routing hooks
  build on this next.)
  **Two responses (#366, ✅ SHIPPED):** what people see is the *response*, derived from
  the stored path and the severity (no migration): **Full response** (Engineering Lead +
  Support Lead) for `internal`, or ANY incident at SEV1/SEV2; **Support-led** (Support
  Lead only, nobody paged) for `external`/`support` at SEV3. The path is shown as the
  *reason* (`Partner outage`, `Minor`). `rolesFor(path, severity)` gates the roles;
  choosing Support-led at SEV1/SEV2 is refused everywhere; raising a Support-led
  incident to SEV1/SEV2 says why it now needs an Engineering Lead; dropping back to SEV3
  stays Full while an Engineering Lead is engaged. One source of names in
  `src/status/types.ts` (`RESPONSE_LABEL`, `RESPONSE_MEANING`, `ROUTE_REASON_LABEL`).
  **Unclaimed Engineering Lead page (#368, ✅ SHIPPED):** a partner or minor incident
  that is a Full response only because it is SEV1/SEV2, still with no Engineering Lead
  after the severity's window (SEV1 5 min, SEV2 10 min), pages Engineering on-call once
  through the normal escalation ladder (Slack, then SMS and voice via Twilio when
  configured). Cron sweep `sweepUnclaimedLeadPages` (`src/incidents/leadPage.ts`),
  one row per incident in `incident_lead_pages` (migration 0045); the page's alert
  (`source = 'lead_unclaimed'`) stops climbing once someone takes Engineering Lead. A
  drill pages the drill on-call (#317).

- **Alert routing.** *Medium.* **✅ SHIPPED (decision layer).** An inbound alert carries
  a `route` (`internal`|`external`, migration 0012; default internal), and a fixed
  route→action table (`src/oncall/routing.ts`, `decideAlertRoute`) decides what happens:
  **internal** → engage on-call escalation (page); **external** → do NOT page, post a
  comms notice with a Create-incident button to `ONCALL_FALLBACK_CHANNEL` for a human to
  promote. `POST /api/alerts` accepts `route` and calls `routeNewAlert` instead of an
  unconditional `escalateNew` — this is where "external = no on-call page" actually bites
  (on-call is engaged by an alert, never by declaring an incident). Promoting an alert
  carries its `route` → the incident's `routing_path`. Hard-coded, not a rule builder.

  **Killer use case — upstream/partner incidents (Den, 2026-09-03).** **✅ SHIPPED.**
  A **partner status-page monitor** (`src/oncall/partnerMonitor.ts`) polls a configured
  list of upstream status pages (`PARTNER_STATUS_FEEDS` var — Statuspage.io-style
  `…/api/v2/status.json`) on the 1-min cron, throttled to every 5th minute. When a
  partner is not operational it emits a `route:"external"` alert (→ comms notice +
  Create-incident button, **no on-call page**, indicator→severity), dedup'd per partner
  so it fires once; a later check only speaks up when the partner's status changed (one
  line in the open incident, #676); auto-resolves when the partner recovers. Config var, not a
  management UI. Monitor
  **partner/upstream status pages** (many expose a Statuspage.io/Atom/JSON feed or
  webhook). When a watched partner posts an incident, run a fixed workflow: **prompt to
  update our status page** (a component depends on that partner) and/or **prompt to open
  an incident on the external routing path** (Support-Lead-only, no eng page — ties to
  routing paths). This is a distinct alert *source* (a poller/webhook over partner
  status feeds) feeding the routing decision — arguably the highest-value alert-routing
  application for us, since upstream POS/partner outages are exactly the "communicate,
  don't fix" case.

- **Scheduled maintenance.** *Medium.* **✅ SHIPPED.** First-class planned windows
  (`maintenance_windows`, migration 0013) — distinct from incidents (no post-mortem, no
  Slack channel). Schedule via `POST /api/maintenance` / the web "Scheduled maintenance"
  section; a cron reconcile on the 1-min sweep (`reconcileMaintenance`) flips affected
  components to `under_maintenance` when the window starts and back to `operational` when
  it ends (idempotent, cron-driven — no live timer). Cancel restores components.
  Surfaced in `/api/status` + the web section. One fixed window shape, no recurrence builder.
  Incidents that overlap a window, or start within an hour of one ending, show it on the
  pinned Slack card and the web incident page, and the answerer and post-mortem draft get
  it as context (#286, `src/maintenance/overlap.ts`).

- **On-call roster management (engineering only).** *Small — mostly done.* **✅ SHIPPED.**
  The rotation + overrides already existed; this reframes the web **On-call** section as
  the **Engineering roster** explicitly — header labelled "(Engineering roster)", a
  "Rotation & overrides" subheading, and a note that **Support is always-on — no
  rotation** (only Engineering has a rotation). No support-rotation concept existed in
  code to remove; a label/clarity change (no logic).

- **Escalations list.** *Small.* **✅ SHIPPED.** A standing cross-alert log
  (`listEscalationEvents`, `src/oncall/escalationPath.ts`) — every escalation event
  across ALL alerts (firing/acked/resolved), joined to alert title/status/incident,
  newest first. Folded into `GET /api/oncall` as `escalation_events`; rendered as an
  **Escalations** list in the web On-call section. Distinct from the per-alert trail —
  not every incident has one.

- **Escalation-path diagram (read-only, explanatory).** *Small.* **✅ SHIPPED.**
  `buildEscalationPath` (`src/oncall/escalationPath.ts`) derives the fixed ladder purely
  from config as an annotated set of steps (page channel → L0 primary → L1 next +
  `@manager` → L2 `@channel`), each labelled with the real `ONCALL_ACK_TIMEOUT_MIN` wait
  and L2 marked terminal. Folded into `GET /api/oncall` as `path`; rendered as a
  read-only **Escalation path** diagram in the web On-call section (view-only, no Edit —
  the ladder stays hard-coded per stance).

- **Alerts = inbound monitoring + Zendesk webhooks.** *Small–Medium.* **✅ SHIPPED (Zendesk).**
  `POST /api/alerts/zendesk` — a Zendesk trigger webhook POSTs a templated JSON body,
  verified with a shared-secret `X-Signature: sha256=<hex>` (keyed on
  `ZENDESK_WEBHOOK_SECRET`, same scheme as `/api/alerts`; unset = receiver disabled).
  `src/oncall/zendesk.ts` maps the Zendesk-shaped payload → `AlertInput` (priority→severity,
  solved/closed→resolve, `dedup_key=zendesk:<ticket id>`, defaults `route:"external"`) and
  reuses `ingestAlert` + `routeNewAlert` — Zendesk is one adapter behind the same pipeline,
  the alert model is unchanged. Setup docs (which trigger, webhook, URL, secret, JSON
  template) in `docs/DEPLOY.md`. No IMAP/SMTP, no mailbox polling.

- **Follow-ups (first-class) + historical incidents.** *Medium.* **✅ SHIPPED.**
  `GET /api/followups?open=` — cross-incident action items joined to their incident +
  post-mortem (open/done, owner, Jira key); `GET /api/history?severity=&routing_path=`
  — browsable past incidents (newest first, with has-postmortem + open-action counts +
  filters). Web **Follow-ups & history** section: an outstanding/all follow-ups list and
  a filterable incident-history list. `src/reporting/followups.ts`, read-only over
  existing tables — no migration.

- **Post-incident flow (surface the fixed checklist).** *Small.* **✅ SHIPPED.**
  `buildPostIncidentFlow` (`src/postmortem/postIncidentFlow.ts`) derives the FIXED
  checklist per incident from existing data — no builder, no new table, no writes:
  resolved → post-mortem drafted → action items captured → action items filed (n/a when
  none) → post-mortem published. Read-only `GET /api/incidents/:id/post-incident-flow`
  (session-gated) + a **Post-incident flow** checklist in the web incident card.

- **Insights = dashboards.** *Medium — "definitely useful".* **✅ SHIPPED.**
  `GET /api/insights?period=` (`src/reporting/insights.ts` — `buildInsights`) aggregates
  over the recorded data: volume **by severity**, **by routing path**, a **monthly
  opened/resolved trend**, MTTR per bucket + overall, and the open action-item backlog.
  Web **Insights section** (`InsightsSection`) renders it with monochrome bar charts +
  a period selector (30d/90d/all) — no chart lib, matches the borderless stance. Builds
  on the reporting metrics.

- **MCP connector for Claude (analytics-first).** *Medium — Den, 2026-09-03.* **✅ SHIPPED.**
  MCP-over-HTTP at **`POST /mcp`** (`src/mcp/server.ts`) — a minimal, self-contained
  JSON-RPC 2.0 handler for the core MCP methods (`initialize` / `tools/list` /
  `tools/call`, plus `ping` + `notifications/initialized`), no SDK dependency
  (single-tenant, opinionated). Per-agent bearer tokens are managed on the web MCP agents page (Engineering members only), stored as SHA-256 hashes, immediately revocable, and only valid while their creator is on the Engineering team. People can also sign in as themselves from Claude through Enterprise Managed Auth (#382): Claude-issued assertions only, one allowed email domain, matched to a Slack user by email, one-hour tokens, actions credited to the person.
  Read-only analytics tools plus narrowly scoped live-response actions: `raise_incident`, `post_update`, `set_status` (investigating/identified/monitoring only) and `set_severity`, each audited with the agent as actor (`mcp:<agent>`). The three tools that target an existing incident refuse resolved incidents. No MCP resolve/close tools are exposed: resolve stays a human joint sign-off.
  `get_report` (metrics over a period), `get_insights` (severity/path/monthly-trend +
  MTTR breakdowns), `list_follow_ups` (cross-incident action items), `list_incidents`
  (history with severity/path filters). This is where an LLM adds the most value —
  cross-incident pattern mining over recorded data. Live-response tools
  (declare/update from Claude) remain a deliberate, secondary later addition.

- **Conversational control — @-mention the bot in-channel (Den, 2026-09-03).** *Medium.* **✅ SHIPPED.**
  `@Incident Management <instruction>` in a mapped incident channel is classified to an
  intent (`src/incidents/intent.ts`: OpenAI JSON-mode classifier + a deterministic
  rule-based fallback/fake) and dispatched via `applyIntent` through the SHARED command
  functions — a THIRD surface alongside slash commands + the button panel. Handles:
  **update** ("update please"), **status** ("set status to identified"), **severity**
  ("this is sev1"), **escalate** ("escalate to @alice"), **summarize** ("what's the
  summary?" → new on-demand DO `summarize` command), **resolve** (→ joint-resolve). An
  unrecognised mention gets a help reply; unmapped channels are ignored. The
  `app_mention` plumbing already existed; this added the intent→action step.

- **Catalog / Pay calculator — NOT useful for us.** Den: "not sure the catalog is
  useful." incident.io's service/ownership **Catalog** (under "Nexus") is
  multi-tenant/large-org tooling; our fixed component list already covers it. The
  **Pay calculator** (on-call compensation) is likewise out of scope. **Parked** unless
  a concrete need appears.

## Next (capability gaps — real functionality, not config)

Ordered roughly by value/effort. Each non-trivial item gets its own mini-spec.

- **Status-page prompt (severity-gated, coupled to StatuspageSink).** **✅ SHIPPED (#94).**
  Each human-written update or resolve on an incident at or above
  `STATUSPAGE_MIN_SEVERITY` (default sev2) is posted to the channel as a proposed
  customer update, mentioning the Customer Support Lead if claimed; 👍 publishes it
  through the real `StatuspageSink` (creating and linking the Statuspage incident on
  the first one), ❌ skips. Config-gated on `STATUSPAGE_API_KEY` + `STATUSPAGE_PAGE_ID`;
  tested against a fake API. Internal AI summaries stay **automatic** —
  a wrong internal note is cheaply corrected, so no gate there (decided). The only
  place a human 👍 is warranted is the **outbound-to-customers** hop: when a
  qualifying (e.g. ≥ Major) update would mirror to Statuspage.io, prompt "post this
  to the status page?" first. This is the "one hard-coded workflow" — it *is* this
  prompt, not a separate concept — and it can't be built until the StatuspageSink
  exists (see Later) and severity is modelled.

- **Incident action buttons in Slack (slash commands optional).** *Medium.* **✅ SHIPPED.**
  Every incident action is now a **button on the incident-controls panel** the bot posts
  to the channel on declare (alongside the roles panel): **Post update**, **Change status**,
  **Escalate**, **Change severity** (each opens a `views.open` modal), and **Request resolve**
  (the two-person joint-resolve flow). All route through the shared `postIncidentUpdate` /
  `setSeverity` / `requestResolve` / escalate functions via `/slack/interactivity`
  (`block_actions` + `view_submission`), so Slack buttons, slash commands, and web all drive
  one path. Slash commands remain as an optional power-user path. One fixed button set — not
  a configurable action builder. (`src/incidents/controls.ts`.)

- **Emoji accept/reject on app suggestions.** *Small–medium.* Let responders act on
  a suggestion the **app itself** posts (an AI-drafted status update, "post this to
  the status page?", "publish this post-mortem draft?") by reacting **✅ / ❌** on the
  bot's message — no button, no typing. Generic substrate: when the bot posts a
  suggestion it records `(channel, ts, kind, payload, status=pending)` in a new
  `incident_suggestions` table and seeds the ✅/❌ affordances; a `reaction_added`
  handler resolves `(channel, ts)` to a pending suggestion and dispatches
  accept/reject (first reaction wins, reactor recorded). Reactions on anything NOT a
  tracked suggestion are ignored — this is deliberately not "pin any message".
  Needs the `reaction_added` event (already subscribed) + the `reactions:read` bot
  scope. First real producers to wire: **joint-resolve confirm** (✅ confirms) and
  **post-mortem publish** (✅ publish / ❌ discard) — both exist today — with the
  deferred Statuspage prompt plugging into the same layer once StatuspageSink lands.
  (Requested 2026-09-03; parked to keep the first real end-to-end declare unblocked.)

  **Candidate suggestion producers** (the substrate is generic; each is a `kind` +
  payload the ✅/❌ dispatcher knows how to apply):
  - **Joint-resolve confirm** — Eng requests resolve → **Confirm resolve** / **Cancel**
    buttons (confirmer ≠ requester still enforced). Moved off ✅/❌ reactions; cards from
    before the change still take them. *Exists today.*
  - **Post-mortem publish** — auto-draft ready → **Publish** / **Keep as draft** buttons
    (moved off ✅/❌ reactions: the buttons vanish once decided, stray reactions
    decide nothing but get the reactor a private, once-per-prompt hint naming the
    buttons (#350); prompts posted before the change still take ✅/❌). **✅ Wired**
    (`src/postmortem/suggest.ts`: posted once after resolve; a web publish closes it).
  - **Status-page mirror (≥ severity)** — "post this update to the status page?" →
    **Publish to Statuspage** / **Skip** buttons (moved off 👍/❌; superseded proposals
    lose their buttons). **✅ Wired** (`src/status/statuspageGate.ts`, #94).
  - **Severity-change suggestion** — AI/ticket-volume signal suggests a bump
    ("looks like SEV1?") → ✅ applies `setSeverity`, ❌ dismiss.
  - **Auto-drafted status update** — the 15-min AI summary posted as a *suggested*
    update for qualifying incidents → ✅ accept as official, ❌ discard/regenerate
    (internal notes stay automatic by default).
  - **On-call escalation ack** — paged responder reacts ✅ to acknowledge and stop
    the ladder (emoji path alongside the Block-Kit Ack button). *Ties to on-call slice 3.*
  - **Role claim** — ✅ on the "Take Engineering/Support Lead" prompt claims the role
    (emoji alternative to the Block-Kit button).
  Start with the two that exist today; the rest attach to the same table + dispatcher
  as their producers land.

## On-call *(shipped — see Shipped above)*

The one large epic is **complete**: rotation, HTTP alert ingestion, the three-level
escalation ladder (cron-driven), Slack + optional Twilio notifiers with phone ack, the
alert→incident bridge, and the web On-call section all landed. Design and the resolved
decisions live in [`docs/SPEC_ONCALL.md`](docs/SPEC_ONCALL.md); the runtime overview is
ARCHITECTURE §13. Nothing here is a config surface — one rotation shape, one escalation
shape, one alert source, all hard-coded per the product stance above.

## Later (deferred)
- **StatuspageSink** real implementation (currently a stub) + Statuspage
  outbound-webhook subscription (consume component/incident events back).
- **Recall.ai** call transcription (Zoom / Meet / Teams / Webex) behind the
  abstraction.
- **Custom domains** per environment (code already origin-relative; DNS only).
- **Status-page fixtures:** dev-only `?fixture=<name>` preview route rendering
  hardcoded states (all-operational, degraded, partial/major outage, each incident
  lifecycle phase, maintenance) + `scripts/shoot-states.ts` driving `wrangler dev`
  with Playwright to save `screenshots/<state>.png`. Lightweight — not Storybook.
