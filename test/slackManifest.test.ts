import { describe, expect, it } from "vitest";

// Keeps slack/manifest.template.json in step with the code (#402): every Slack
// Web API method the worker calls must be covered by a bot scope in the
// manifest, and every Events API event the worker handles must be subscribed.
// Source files are pulled in as raw text at build time (Vite glob), since the
// Workers test pool has no filesystem.

const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const templateRaw = Object.values(
  import.meta.glob("../slack/manifest.template.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
)[0];

interface Manifest {
  features: {
    app_home: { home_tab_enabled: boolean };
    slash_commands: { command: string; url: string; should_escape: boolean }[];
  };
  oauth_config: { redirect_urls: string[]; scopes: { user: string[]; bot: string[] } };
  settings: {
    event_subscriptions: { request_url: string; bot_events: string[] };
    interactivity: { is_enabled: boolean; request_url: string };
  };
}

const manifest = JSON.parse(templateRaw) as Manifest;
const code = Object.values(sources).join("\n");

/** Bot scope(s) each Web API method needs. `[]` = no scope (views.*). A method
 * the code calls that is missing here fails the test, so a new call forces a
 * decision about its scope. */
const METHOD_SCOPES: Record<string, string[]> = {
  "chat.postMessage": ["chat:write"],
  "chat.postEphemeral": ["chat:write"],
  "chat.update": ["chat:write"],
  "conversations.create": ["channels:manage"],
  "conversations.archive": ["channels:manage"],
  "conversations.unarchive": ["channels:manage"],
  "conversations.invite": ["channels:manage"],
  "conversations.setTopic": ["channels:manage"],
  "conversations.info": ["channels:read"],
  "conversations.members": ["channels:read"],
  "conversations.history": ["channels:history"],
  "conversations.replies": ["channels:history"],
  "pins.add": ["pins:write"],
  "reactions.add": ["reactions:write"],
  "reactions.remove": ["reactions:write"],
  "usergroups.list": ["usergroups:read"],
  "usergroups.users.list": ["usergroups:read"],
  "usergroups.users.update": ["usergroups:write"],
  "users.list": ["users:read"],
  "users.info": ["users:read"],
  "users.lookupByEmail": ["users:read", "users:read.email"],
  "views.open": [],
  "views.update": [],
  "views.publish": [],
  "openid.connect.token": [], // user-token OIDC flow; covered by the user scopes
};

/** Bot event subscription(s) each handled event type needs. */
const EVENT_SUBSCRIPTIONS: Record<string, string[]> = {
  app_home_opened: ["app_home_opened"],
  app_mention: ["app_mention", "app_mentions:read"],
  member_joined_channel: ["member_joined_channel", "channels:read"],
  message: ["message.channels", "channels:history"],
  reaction_added: ["reaction_added", "reactions:read"],
};

/** Scopes the code doesn't call yet but the manifest grants on purpose. */
const AHEAD_OF_CODE: Record<string, string> = {
  "users:read.email": "per-user MCP identity (#382) maps a person to their Slack user by email",
  commands: "the /incident slash command",
};

function methodsCalled(): string[] {
  const prefixes = "chat|conversations|pins|reactions|usergroups|users|views|openid|im|files|bookmarks|team|auth";
  const re = new RegExp(`["'\`/]((?:${prefixes})\\.[a-zA-Z]+(?:\\.[a-zA-Z]+)*)["'\`]`, "g");
  return [...new Set([...code.matchAll(re)].map((m) => m[1]))].sort();
}

function eventsHandled(): string[] {
  const re = /\b(?:event|ev)\??\.type\s*[!=]==\s*"([a-z_]+)"/g;
  return [...new Set([...code.matchAll(re)].map((m) => m[1]))].filter((t) => t !== "url_verification").sort();
}

describe("Slack app manifest template (#402)", () => {
  it("finds the source files and the template", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    expect(templateRaw).toContain("{{BASE_URL}}");
  });

  it("every Web API method the code calls has its bot scopes in the manifest", () => {
    const called = methodsCalled();
    expect(called).toContain("chat.postMessage"); // the scan works
    const unknown = called.filter((m) => !(m in METHOD_SCOPES));
    expect(unknown, "add these methods to METHOD_SCOPES with the scope they need").toEqual([]);
    const missing = called.flatMap((m) => METHOD_SCOPES[m].filter((s) => !manifest.oauth_config.scopes.bot.includes(s)).map((s) => `${s} (${m})`));
    expect(missing).toEqual([]);
  });

  it("every event the code handles is subscribed, with its scope", () => {
    const handled = eventsHandled();
    expect(handled).toEqual(expect.arrayContaining(["app_home_opened", "reaction_added"])); // the scan works
    const unknown = handled.filter((e) => !(e in EVENT_SUBSCRIPTIONS));
    expect(unknown, "add these events to EVENT_SUBSCRIPTIONS").toEqual([]);
    const granted = [...manifest.settings.event_subscriptions.bot_events, ...manifest.oauth_config.scopes.bot];
    const missing = handled.flatMap((e) => EVENT_SUBSCRIPTIONS[e].filter((x) => !granted.includes(x)));
    expect(missing).toEqual([]);
  });

  it("grants no bot scope or event the code doesn't need", () => {
    const needed = new Set<string>([
      ...methodsCalled().flatMap((m) => METHOD_SCOPES[m] ?? []),
      ...eventsHandled().flatMap((e) => EVENT_SUBSCRIPTIONS[e] ?? []),
      ...Object.keys(AHEAD_OF_CODE),
    ]);
    expect(manifest.oauth_config.scopes.bot.filter((s) => !needed.has(s))).toEqual([]);
    expect(manifest.settings.event_subscriptions.bot_events.filter((e) => !needed.has(e))).toEqual([]);
  });

  it("points every request URL at the worker's routes", () => {
    expect(manifest.settings.event_subscriptions.request_url).toBe("{{BASE_URL}}/slack/events");
    expect(manifest.settings.interactivity).toEqual({ is_enabled: true, request_url: "{{BASE_URL}}/slack/interactivity" });
    expect(manifest.oauth_config.redirect_urls).toEqual(["{{BASE_URL}}/auth/callback"]);
    expect(manifest.features.app_home.home_tab_enabled).toBe(true);
    const [cmd] = manifest.features.slash_commands;
    expect(cmd.command).toBe("/incident");
    expect(cmd.url).toBe("{{BASE_URL}}/slack/commands");
    // /incident escalate reads <@U…> mentions, which Slack only sends when escaping is on.
    expect(cmd.should_escape).toBe(true);
    // Sign in with Slack asks for exactly these user scopes (src/auth/oidc.ts).
    expect(code).toContain('OIDC_SCOPES = "openid profile"');
    expect(manifest.oauth_config.scopes.user.sort()).toEqual(["openid", "profile"]);
  });

  it("holds no secrets, tokens, team ids or real hosts", () => {
    expect(templateRaw).not.toMatch(/xox[abpr]-|workers\.dev|slack\.com\/client|\bT0[A-Z0-9]{6,}\b/);
  });
});
