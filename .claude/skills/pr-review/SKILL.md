---
name: pr-review
description: Review standards for pull requests in this repo (Cloudflare Workers incident-management tool). Use when reviewing a PR or diff here, before posting review comments.
---

# PR review standards

How to review a change to this repo. Read this before reviewing, then read
`NORTH_STAR.md` (invariants) and the relevant section of `docs/ARCHITECTURE.md`
for whatever the PR touches.

This file is meant to grow. See **Evolving these standards** at the end.

## 1. Run the green gate

The same gate every PR must pass (see `NORTH_STAR.md`, "How to work"):

```bash
npm ci && npm --prefix web ci
npm run web:build        # vitest needs ./public from the web build
npm run typecheck
npm test
```

Report the pass/fail counts in the review. If setup fails, say where it failed;
do not guess at results. A PR that changes `package.json` must also change the
matching `package-lock.json`, and `npm ci` must still work (lockfiles are
generated with npm 11 so the `libc` fields are kept).

## 2. Invariants: any violation is blocking

From `NORTH_STAR.md`. Flag these as **blocking**:

- **Works with no setup.** Single tenant, hard-coded process. A few optional
  settings may exist, each with a sensible default, and nobody has to visit them
  to use the tool. A setting that is required before the tool works, a builder,
  a per-tenant table or a tenant column is out.
- **No live timers.** Time-driven work is a Durable Object alarm (per incident)
  or a cron sweep. `setTimeout`/`setInterval` for business logic is wrong.
- **D1 is the source of truth.** The incident engine never calls Statuspage
  directly; it goes through `StatusSink` (`src/status/`). The internal sink is
  always on.
- **Roles and resolve.** Only Engineering Lead and Customer Support Lead. Joint
  resolve enforces confirmer ≠ requester, and no flow may hard-require an
  unclaimed role (that deadlocks). Force close (#557) is the only one-person
  close: it needs a reason, the lowest severity, and stays out of metrics.
- **Only the outbound-to-customers hop has a human gate.** Internal AI summaries
  stay automatic.
- **Named wrangler envs don't inherit.** A new binding, var, cron, DO or
  migration in `wrangler.jsonc` must be repeated in every named env (`test`, and
  any others). Non-secret config is a `var`; only credentials are secrets.
- **UI is black/white ShadCN, borderless.** No side borders, ever.
- **Out of the way when not wanted** (invariant 9). A new required field,
  mandatory step or blocking prompt in a responder's path is blocking, unless
  it is escalation, the joint resolve or the customer-facing approval. Help
  (summaries, answers, suggestions) must be optional and ignorable.

## 3. Security checklist

- **Inbound webhooks verify a signature before doing anything**, with a
  constant-time compare (`timingSafeEqual`), over the exact raw body:
  Slack (`src/slack/verify.ts`, 5-minute timestamp window), alerts and Zendesk
  (`src/oncall/alertVerify.ts`, `X-Signature`), Twilio
  (`src/oncall/twilioVerify.ts`). A new webhook route needs the same, plus a
  test that a bad or missing signature is rejected.
- **Slack acks within 3 seconds.** Heavy work is handed off (DO, `waitUntil`),
  not done inline in the request.
- **Web routes call `getSession`** and reject when it is null. Login is Sign in
  with Slack (OIDC) with a `team_id === SLACK_TEAM_ID` check. Webhook routes do
  not use OIDC. `AUTH_MODE=bypass` must never be reachable outside E2E/local.
- **Bearer-token routes** (e.g. `/mcp`) reject missing or wrong tokens and
  compare in constant time. Removing or renaming a token var is a breaking
  change: call it out and check `docs/DEPLOY.md` and the ARCHITECTURE §10 env
  table are updated.
- **SQL uses bound parameters** (`.bind(...)`), never string interpolation of
  user or Slack input.
- **State-changing actions write to the audit log** (`recordAudit` in
  `src/audit/log.ts`) with the right source (`web` / `slack` / `system`).
- **No secrets, tokens or real workspace IDs in code, tests or docs.** The repo
  is public.
- **User-supplied text rendered in Slack or web** is escaped or passed as plain
  text (no injected mrkdwn mentions like `<!channel>` from user input).

## 4. Tests

- New behaviour has tests; a bug fix has a test that fails without the fix.
- Tests are deterministic and offline: Slack/OpenAI/Twilio/Jira via the
  injected fakes (`src/clients/fake*.ts`), DO alarms advanced in-test, no
  wall-clock waits, no real network.
- Shared D1 (tests in a file share one database): each test file uses **unique ids**,
  `INSERT OR IGNORE`, and cleans up only its own rows. Flag tests that wipe
  whole tables or rely on run order.
- Webhook tests forge correctly signed requests using the secrets in
  `vitest.config.ts`, so the real verify path runs.
- A new env var used in tests is added to `vitest.config.ts` bindings and
  `test/env.d.ts`.

## 5. Migrations and data

- New migrations are the next number in `migrations/`, never edit an applied
  migration, and are safe to re-run (idempotent `CREATE ... IF NOT EXISTS`,
  guarded `ALTER`s).
- New columns read by old code paths have a default, and the code handles rows
  written before the migration.

## 6. Docs

- A new env var appears in the ARCHITECTURE §10 table and `.dev.vars.example`.
- A shipped feature updates "Current state" in `NORTH_STAR.md` and `ROADMAP.md`.
- Deploy or setup steps go in `docs/DEPLOY.md`.
- A user-visible feature change (added, removed, renamed or behaviour the
  site describes) updates the public website in `site/` in the same PR, per
  `.claude/skills/website/SKILL.md`. Missing it is **should fix**; a site that
  advertises a removed feature is **blocking**. The PR body may instead say
  "Website: no change needed because …".

## 7. Writing the review

- Lead with a one-line verdict.
- Only report what you verified against the code. Rank by severity:
  **blocking** (bug, security hole, invariant broken, tests fail), **should fix**
  (missing test, missing docs, risky pattern), **nit** (at most three).
- Point to the file and line, say what goes wrong and in what scenario, and
  suggest the fix.
- Review as a comment only (never an approving or "request changes" review),
  and never push to someone else's PR branch or close it.
- Whether to merge after the review is decided by the automation that runs the
  review, not by this file. State clearly in the verdict whether there are
  blocking findings and whether the green gate passed, so that decision can be
  made from the review alone.

## Evolving these standards

When a review finds a problem that this file would have caught had it said so,
or the maintainers settle a convention in a PR discussion, propose an addition:

1. Make a branch off `main` (e.g. `review-standards/<YYYY-MM-DD>`).
2. Edit only this file. Add the rule to the section it belongs in, or to
   **Learned standards** below, as one short bullet with the PR number it came
   from.
3. Open one PR for the run with all additions, explaining each in a sentence.
   If an open PR already edits this file, comment there instead.
   Never commit to `main` directly. A human merges it.

Keep rules concrete and checkable. Remove or merge rules that turn out wrong
or duplicated rather than letting the file grow without limit.

## Learned standards

_None yet._
