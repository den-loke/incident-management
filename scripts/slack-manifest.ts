// Writes the Slack app manifest for one environment (#402).
//
//   node scripts/slack-manifest.ts --env test            # base URL from wrangler.jsonc
//   node scripts/slack-manifest.ts --base-url https://… --name "Incidents"
//   node scripts/slack-manifest.ts --env test --out slack/manifest.test.json
//
// It fills the two placeholders in slack/manifest.template.json:
//   {{BASE_URL}}  the worker's public URL (APP_BASE_URL of the env), no trailing slash
//   {{APP_NAME}}  the app and bot name; "Incidents (test)" for non-production envs
// and prints the JSON (or writes it with --out). Paste it into Slack: "Create New
// App → From a manifest", or an existing app's "App Manifest" page. The template
// holds no secrets, tokens or team ids; those stay in `wrangler secret put`.
//
// test/slackManifest.test.ts keeps the template's scopes and events in step with
// the Slack calls and events in src/.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { toDrillsOnlyManifest } from "./manifestDrillsOnly.ts";

const ROOT = path.join(import.meta.dirname, "..");
const TEMPLATE = path.join(ROOT, "slack", "manifest.template.json");
const APP_NAME_MAX = 35; // Slack's limit for display_information.name

/** Strip // and /* *\/ comments from JSONC, leaving string contents alone. */
export function stripJsonComments(src: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < src.length) {
    const c = src[i];
    if (inString) {
      out += c;
      if (c === "\\") {
        out += src[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
    } else if (c === "," && /^\s*[}\]]/.test(src.slice(i + 1))) {
      // A trailing comma is legal in JSONC but not in JSON (only outside strings).
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** APP_BASE_URL of a wrangler env, read from wrangler.jsonc. */
export function baseUrlForEnv(envName: string): string {
  const raw = readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8");
  const cfg = JSON.parse(stripJsonComments(raw)) as {
    env?: Record<string, { vars?: Record<string, unknown> }>;
  };
  const url = cfg.env?.[envName]?.vars?.APP_BASE_URL;
  if (typeof url !== "string" || !url) {
    throw new Error(`wrangler.jsonc has no env.${envName}.vars.APP_BASE_URL; pass --base-url instead`);
  }
  return url;
}

/**
 * Fill the template's placeholders. Throws on a bad URL or a leftover placeholder.
 * `drillsOnly` (#547) registers `/drill` in place of `/incident` and drops the
 * user-group scopes, for an install running with DRILLS_ONLY=true.
 */
export function renderManifest(template: string, opts: { baseUrl: string; appName: string; drillsOnly?: boolean }): string {
  let base: URL;
  try {
    base = new URL(opts.baseUrl);
  } catch {
    throw new Error(`not a URL: ${opts.baseUrl}`);
  }
  if (base.protocol !== "https:") throw new Error("the base URL must be https (Slack refuses http request URLs)");
  if (base.search || base.hash) throw new Error("the base URL must not have a query or fragment");
  const baseUrl = base.toString().replace(/\/+$/, "");
  const appName = opts.appName.trim();
  if (!appName || appName.length > APP_NAME_MAX) {
    throw new Error(`the app name must be 1–${APP_NAME_MAX} characters`);
  }
  // JSON-escape the values so a quote in a name can't break the document.
  const json = (s: string) => JSON.stringify(s).slice(1, -1);
  const filled = template.replaceAll("{{BASE_URL}}", json(baseUrl)).replaceAll("{{APP_NAME}}", json(appName));
  const left = filled.match(/\{\{[A-Z_]+\}\}/);
  if (left) throw new Error(`unfilled placeholder ${left[0]} in the template`);
  const manifest = JSON.parse(filled);
  if (opts.drillsOnly) toDrillsOnlyManifest(manifest);
  return JSON.stringify(manifest, null, 2) + "\n";
}

function main(argv: string[]): void {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      console.log("usage: node scripts/slack-manifest.ts (--env <name> | --base-url <https://…>) [--name <app name>] [--out <file>] [--drills-only]");
      return;
    }
    if (a === "--drills-only") {
      args.set("drills-only", "true");
      continue;
    }
    if (!a.startsWith("--") || i + 1 >= argv.length) throw new Error(`bad argument: ${a}`);
    args.set(a.slice(2), argv[++i]);
  }
  const envName = args.get("env");
  const baseUrl = args.get("base-url") ?? (envName ? baseUrlForEnv(envName) : undefined);
  if (!baseUrl) throw new Error("pass --env <name> or --base-url <https://…>");
  const appName = args.get("name") ?? (envName === "production" ? "Incidents" : `Incidents (${envName ?? "test"})`);
  const manifest = renderManifest(readFileSync(TEMPLATE, "utf8"), { baseUrl, appName, drillsOnly: args.has("drills-only") });
  const out = args.get("out");
  if (out) {
    writeFileSync(out, manifest);
    console.error(`wrote ${out}`);
  } else {
    process.stdout.write(manifest);
  }
}

if (import.meta.filename === path.resolve(process.argv[1] ?? "")) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  }
}
