# incident-management

Slack-first incident management tool. Cloudflare-native (Workers, Durable
Objects, D1, Workflows). Mirrors status to statuspage.io; incident operations
run through Slack. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

**Start here:** [`NORTH_STAR.md`](NORTH_STAR.md) — the goal, hard invariants,
current state, and what to build next (the source of intent for goal-driven
development). The ordered feature list is [`ROADMAP.md`](ROADMAP.md).

## Develop

```bash
npm ci && npm --prefix web ci
npm run web:build   # vitest needs ./public from the web build
npm run typecheck   # worker + scripts
npm run test        # vitest (vitest-pool-workers) — deterministic, no network
```

CI (`.github/workflows/ci.yml`) runs this gate and the browser regressions below
on every PR and on `main`.

Browser routing regressions (local Worker + built SPA, browser-only API fixtures):

```bash
npm --prefix web exec -- playwright install chromium  # once
npm run web:build
npm --prefix web run test:routing
```

The app uses path URLs (`/insights`, `/incidents/INC-42`) and browser history.
Old `/#/path` and `/?incident=INC-42` links are replaced in-place, preserving
unrelated query parameters; an explicit hash route takes precedence. Sign-in
returns to the requested local app page. The existing Worker SPA fallback handles
direct loads/refreshes; API, auth, Slack and health endpoints remain Worker-owned.

## Local development WITHOUT Slack

You can run and drive a full fake incident locally with no Slack workspace and
no OpenAI key — the Durable Object swaps in in-process fakes when
`AUTH_MODE=bypass`, while the internal status page is still written to the local
D1.

1. Copy `.dev.vars.example` to `.dev.vars` and use the **LOCAL NO-SLACK
   PROFILE** at the bottom (`AUTH_MODE=bypass`, `SLACK_SIGNING_SECRET=dev-secret`).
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
