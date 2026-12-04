#!/usr/bin/env node
// Fails if any page scrolls sideways at phone width (#210).
//
// Run against a local or test server with seeded data (long incident names,
// open alerts, a rotation):
//
//   BASE_URL=http://localhost:8787 node web/scripts/check-phone-overflow.mjs
//
// Locally, `npm run dev` with AUTH_MODE=bypass in .dev.vars skips sign-in.
// Needs Playwright with a Chromium build (not a repo dependency; it is
// preinstalled on the factory machines). Exits 1 on any overflow.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  console.error("playwright is not installed; install it or run where it is available");
  process.exit(2);
}

const BASE = (process.env.BASE_URL ?? "http://localhost:8787").replace(/\/$/, "");
const WIDTH = Number(process.env.PHONE_WIDTH ?? 390);
const ROUTES = (process.env.ROUTES ?? "/,/incidents,/follow-ups,/on-call,/maintenance,/teams,/audit,/insights,/requests,/decision-guide")
  .split(",")
  .filter(Boolean);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: WIDTH, height: 844 } });
const failures = [];

async function overflow() {
  return page.evaluate(() => {
    const el = document.documentElement;
    const dialog = document.querySelector('[role="dialog"]');
    const r = dialog?.getBoundingClientRect();
    return {
      page: el.scrollWidth - el.clientWidth,
      dialog: r ? Math.max(0, Math.ceil(r.right - el.clientWidth), Math.ceil(-r.left)) : 0,
    };
  });
}

for (const route of ROUTES) {
  await page.goto(BASE + route, { waitUntil: "networkidle" });
  const o = await overflow();
  console.log(`${route}: sideways scroll ${o.page}px`);
  if (o.page > 0) failures.push(`${route} scrolls sideways by ${o.page}px`);

  // The Declare dialog must fit the screen from every page.
  const declare = page.getByRole("button", { name: /declare/i }).first();
  if (await declare.isVisible().catch(() => false)) {
    await declare.click();
    await page.waitForSelector('[role="dialog"]', { timeout: 2000 }).catch(() => {});
    const d = await overflow();
    if (d.dialog > 0 || d.page > 0) failures.push(`${route}: Declare dialog overflows by ${Math.max(d.dialog, d.page)}px`);
    await page.keyboard.press("Escape");
  }
}

await browser.close();
if (failures.length) {
  console.error(`\nFAIL at ${WIDTH}px:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nOK: no sideways scroll at ${WIDTH}px on ${ROUTES.length} routes`);
