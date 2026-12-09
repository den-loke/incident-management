# incident-management

Slack-first incident management tool. Cloudflare-native (Workers, Durable
Objects, D1, cron triggers). Mirrors status to statuspage.io; incident operations
run through Slack. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

**Start here:** [`NORTH_STAR.md`](NORTH_STAR.md) — the goal, hard invariants,
current state, and what to build next (the source of intent for goal-driven
development). The ordered feature list is [`ROADMAP.md`](ROADMAP.md).

**Website:** the public site lives in [`site/`](site/) and is published to GitHub
Pages by [`.github/workflows/pages.yml`](.github/workflows/pages.yml). Feature
changes update it in the same PR (see [`.claude/skills/website/SKILL.md`](.claude/skills/website/SKILL.md)).

## Develop

```bash
npm ci && npm --prefix web ci
npm run web:build   # vitest needs ./public from the web build
npm run typecheck   # worker + scripts
npm run test        # vitest (@cloudflare/vitest-plugin) — deterministic, no network
```

CI (`.github/workflows/ci.yml`) runs exactly this gate on every PR and on `main`.

## Local development WITHOUT Slack

You can run and drive a full fake incident locally with no Slack workspace and
no OpenAI key: with `FAKE_INTEGRATIONS=1` every Slack and OpenAI client is an
in-process fake (`src/clients/deps.ts`), while the internal status page is still
written to the local D1. `AUTH_MODE=bypass` separately skips Slack sign-in on
the dashboard.

1. Copy `.dev.vars.example` to `.dev.vars` and use the **LOCAL NO-SLACK
   PROFILE** at the bottom (`FAKE_INTEGRATIONS=1`, `AUTH_MODE=bypass`,
   `SLACK_SIGNING_SECRET=dev-secret`). An older `.dev.vars` with only
   `AUTH_MODE=bypass` now talks to real Slack/OpenAI: add `FAKE_INTEGRATIONS=1`.
2. Start the Worker:
   ```bash
   npm run dev            # wrangler dev on 127.0.0.1:8787
   ```
3. In another terminal, drive a scripted incident:
   ```bash
   npm run dev:fake-incident
   ```
   The harness forges *validly signed* Slack Events API requests (the real
   `verify → ack → route` path runs) that declare an incident and post chatter.
   Watch the `npm run dev` terminal for `[fake-slack]` / `[fake-openai]` output.

The 15-minute progress-update alarm is exercised deterministically in the
vitest suite (by advancing the DO alarm), not by waiting in real time.
