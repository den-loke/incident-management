// The drills-only Slack manifest (#547), kept free of Node imports so the
// Workers test pool can check it against the template.

/** Bot scopes a drills-only install doesn't need: it never reads or edits real Slack groups. */
export const DRILLS_ONLY_DROPPED_SCOPES = ["usergroups:read", "usergroups:write"];

interface SlashCommand {
  command: string;
  url: string;
  description?: string;
  usage_hint?: string;
  should_escape?: boolean;
}

export interface ManifestShape {
  features?: { slash_commands?: SlashCommand[] };
  oauth_config?: { scopes?: { bot?: string[] } };
}

/**
 * Turn a filled manifest into the drills-only one, in place: `/drill` replaces
 * `/incident` (same URL and escaping), and the user-group scopes are dropped.
 */
export function toDrillsOnlyManifest<T extends ManifestShape>(manifest: T): T {
  const commands = manifest.features?.slash_commands ?? [];
  const incident = commands.find((c) => c.command === "/incident");
  if (!incident || !manifest.features) throw new Error("the template has no /incident command to replace");
  manifest.features.slash_commands = [{
    ...incident,
    command: "/drill",
    description: "Run incident drills",
    usage_hint: "<title> | page | update | status | resolve | escalate | route | request | help",
  }];
  const scopes = manifest.oauth_config?.scopes;
  if (scopes?.bot) scopes.bot = scopes.bot.filter((s) => !DRILLS_ONLY_DROPPED_SCOPES.includes(s));
  return manifest;
}
