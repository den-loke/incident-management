---
name: website
description: Keep the public website (site/, published to GitHub Pages) in step with the product. Use when a change adds, removes, renames or noticeably changes a user-visible feature (Slack commands, @mention phrases, web pages, on-call, status page, post-mortems, MCP tools, deploy story), when refreshing screenshots/, or when asked to edit the website.
---

# Public website

The marketing site is plain static HTML in `site/` (`index.html`, `style.css`),
published to GitHub Pages by `.github/workflows/pages.yml` on every push to
`main` that touches `site/`, `screenshots/` or that workflow. No build step, no
framework, no JavaScript. Images are copied from `screenshots/` into `img/` at
publish time, so the page references them as `img/<file>.png`.

## When a PR must touch the site

A PR that changes what a user can see or do updates `site/index.html` in the
**same PR**:

- **New feature** → add or extend the matching card (`#features`), step
  (`#how`), on-call bullet (`#oncall`) or stack point (`#stack`).
- **Removed or renamed feature, command or phrase** → remove or fix every
  mention. The site must never advertise something that no longer works.
- **Changed behaviour the site describes** (e.g. roles, resolve rules, what
  the status page does) → reword it to match.
- **New or changed UI screen worth showing** → refresh `screenshots/` (see
  `screenshots/README.md`) and, if it earns a place, add a `<figure>` to the
  screenshots grid.

Not needed for: internal refactors, tests, CI, bug fixes that restore the
described behaviour, test-env-only tooling (practice API, E2E), docs-only PRs.
If unsure, say in the PR body "Website: no change needed because …".

## Rules for the copy

- The repo and site are **public**. Never name a company, customer, workspace,
  person, internal URL, Slack/Cloudflare id, or environment value. No test-env
  hostnames. Screenshots use sample data only.
- Describe only what is on `main`. No roadmap promises, no prices, no
  "enterprise" claims: it is not a commercial product.
- Plain, short sentences. Say what it does for the person running an incident.
- Match the product's design invariant: black and white, **borderless** (no
  `border` lines; separate with background and spacing), dark mode via the
  `prefers-color-scheme` tokens at the top of `style.css`.
- Must work at phone width (390px) with no horizontal scroll.

## Checking a change

```bash
rm -rf _site && mkdir -p _site/img && cp -R site/. _site/ && cp screenshots/*.png _site/img/
# open _site/index.html in a browser, at desktop and phone widths, light and dark
```

The `Website` workflow also runs on PRs that touch `site/` or `screenshots/`
and fails if the page links a local file that doesn't exist (e.g. a renamed
screenshot). It only deploys from `main`.
