#!/usr/bin/env node
// Browser routing regressions against the real local Worker + built SPA.
// API fixtures are browser-only; no Slack credentials, external calls, or DB writes.
// Run from the repo: npm run web:build && npm --prefix web run test:routing
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../../", import.meta.url));
const socket = createServer().listen(0, "127.0.0.1");
await once(socket, "listening");
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const base = `http://127.0.0.1:${port}`;
const worker = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--local", "--ip", "127.0.0.1", "--port", String(port)], {
  cwd: root,
  env: { ...process.env, WRANGLER_SEND_METRICS: "false", BROWSER: "none" },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
for (const stream of [worker.stdout, worker.stderr]) stream.on("data", (data) => { output = (output + data).slice(-20000); });
let browser;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      ready = (await fetch(`${base}/health`)).ok;
    } catch { /* still starting */ }
    if (ready || worker.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, `Worker did not start:\n${output}`);
  // These must reach the Worker, not the SPA fallback.
  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  const login = await fetch(`${base}/auth/login?returnTo=/insights`, { redirect: "manual" });
  assert.equal(login.status, 302);
  assert.equal(new URL(login.headers.get("location")).origin, "https://slack.com");

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const errors = [];
  context.on("page", (page) => page.on("pageerror", (error) => errors.push(error.message)));
  await context.addInitScript(() => { window.__initialHistoryLength = history.length; });
  const incident = {
    id: "INC-42", name: "Routing regression incident", status: "investigating", severity: "sev3", routing_path: "internal",
    created_at: "2026-01-01T00:00:00Z", resolved_at: null, identified_at: null, closed_at: null, last_updated_at: null,
    updates: [], roles: [], pending_resolution: null, channel: null, external_links: [], messages: [],
  };
  let signedIn = true;
  await context.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const fixtures = {
      "/api/status": { viewer: { user_id: "U_TEST", name: "Routing tester" }, components: [], incidents: [incident], maintenance: [] },
      "/api/history": { incidents: [] },
      "/api/reports": { opened: 1, resolved: 0, open_now: 1, mttr_seconds: null, mtta_seconds: null, open_action_items: 0 },
      "/api/insights": { total_opened: 1, by_month: [], by_severity: [], by_routing_path: [], open_action_items: 0, overall_mttr_seconds: null },
    };
    if (!signedIn) return route.fulfill({ status: 401, json: { error: "unauthorized" } });
    if (path in fixtures) return route.fulfill({ json: fixtures[path] });
    return route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  const page = await context.newPage();
  async function at(path, heading) {
    await page.waitForURL(`${base}${path}`);
    await page.getByRole("heading", { name: heading, exact: true, level: 1 }).waitFor();
  }
  for (const path of ["/insights", "/incidents/INC-42"]) {
    const heading = path === "/insights" ? "Insights" : "Routing regression incident";
    const response = await page.goto(`${base}${path}`);
    assert.equal(response.status(), 200);
    await at(path, heading);
    await page.reload();
    await at(path, heading);
  }
  console.log("PASS direct deep links and refresh through Worker SPA fallback");

  await page.goto(`${base}/incidents`);
  await at("/incidents", "Incidents");
  await page.evaluate(() => { window.__sameDocument = true; });
  await page.locator("aside").getByRole("link", { name: "Insights", exact: true }).click();
  await at("/insights", "Insights");
  assert.equal(await page.evaluate(() => window.__sameDocument), true);
  await page.goBack();
  await at("/incidents", "Incidents");
  await page.goForward();
  await at("/insights", "Insights");
  console.log("PASS SPA navigation and Back/Forward");

  const incidents = page.locator("aside").getByRole("link", { name: "Incidents", exact: true });
  assert.equal(await incidents.getAttribute("href"), "/incidents");
  const newPage = context.waitForEvent("page");
  await incidents.click({ button: "middle" });
  const tab = await newPage;
  await tab.waitForURL(`${base}/incidents`);
  await tab.getByRole("heading", { name: "Incidents", exact: true, level: 1 }).waitFor();
  assert.equal(page.url(), `${base}/insights`);
  await tab.close();
  console.log("PASS canonical anchor href and native new-tab navigation");

  for (const [old, canonical, heading] of [
    ["/?source=slack#/insights", "/insights?source=slack", "Insights"],
    ["/?incident=INC-42&source=slack", "/incidents/INC-42?source=slack", "Routing regression incident"],
    ["/?incident=INC-42&source=slack#/insights", "/insights?source=slack", "Insights"],
  ]) {
    await page.goto(`${base}${old}`);
    await at(canonical, heading);
    assert.equal(await page.evaluate(() => history.length), await page.evaluate(() => window.__initialHistoryLength));
    await page.locator("aside").getByRole("link", { name: "Incidents", exact: true }).click();
    await at("/incidents", "Incidents");
    await page.goBack();
    await at(canonical, heading);
  }
  // Old hash links encountered while the app is already mounted still work.
  await page.evaluate(() => { location.hash = "/incidents/INC-42"; });
  await at("/incidents/INC-42?source=slack", "Routing regression incident");
  console.log("PASS both legacy formats, hash precedence, query retention and replacement history");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("header select").selectOption("/insights");
  await at("/insights", "Insights");
  await page.goBack();
  await at("/incidents/INC-42?source=slack", "Routing regression incident");
  console.log("PASS mobile navigation and Back");

  for (const path of ["/", "/status"]) {
    await page.goto(`${base}${path}`);
    await at(path, "Status");
  }
  signedIn = false;
  for (const [old, expected] of [
    ["/insights?source=slack", "/insights?source=slack"],
    ["/?incident=INC-42&source=slack", "/incidents/INC-42?source=slack"],
    ["/?incident=INC-42&source=slack#/insights", "/insights?source=slack"],
    ["/status", "/status"],
  ]) {
    await page.goto(`${base}${old}`);
    const signIn = page.getByRole("link", { name: "Sign in with Slack" });
    await signIn.waitFor();
    assert.equal(page.url(), `${base}${expected}`);
    const href = await signIn.getAttribute("href");
    assert.equal(new URL(href, base).searchParams.get("returnTo"), expected);
    // Simulate only the identity provider's completed session; the real OIDC
    // cookie/state/code-exchange round trip is separately covered in auth.test.ts.
    signedIn = true;
    await page.goto(`${base}${new URL(href, base).searchParams.get("returnTo")}`);
    await page.locator("main h1").waitFor();
    assert.equal(page.url(), `${base}${expected}`);
    signedIn = false;
  }
  assert.deepEqual(errors, []);
  console.log("PASS existing status behavior and login return destinations (including legacy links)");
} finally {
  await browser?.close();
  worker.kill("SIGTERM");
  if (worker.exitCode === null) await once(worker, "exit");
}
