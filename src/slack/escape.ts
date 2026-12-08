// Making user- and agent-supplied text safe to drop into Slack mrkdwn.
//
// Two strengths, because the inputs differ:
// - escapeMrkdwn: for TITLES (incident names, alert titles) and external text
//   (alert bodies from webhooks). These never legitimately contain Slack control
//   sequences, so every `&`, `<` and `>` is escaped. `<!channel>` then renders as
//   literal text and pings nobody.
// - neutralizeBroadcasts: for BODIES people type (updates, notes). These can
//   legitimately carry `<@U…>` user mentions and `<#C…>` channel links (Slack
//   sends them that way), so only the whole-channel broadcasts are defused.
//
// The app's OWN broadcasts (stale-update reminder, L2+ escalation) are built in
// code and never pass through these helpers.

/** Escape the three characters Slack treats as control characters in mrkdwn. */
export function escapeMrkdwn(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Undo Slack's escaping of `&`, `<` and `>` in text it sends us (event and
 * slash-command text), for a TITLE taken from it (#359). `&amp;` goes last, so
 * a typed "&lt;" (sent as "&amp;lt;") comes back as "&lt;", not "<". Only for
 * titles: they are escaped again (escapeMrkdwn) everywhere they reach mrkdwn.
 */
export function unescapeSlackText(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * Attribution for anything an agent (MCP) does in an incident channel, so a
 * change nobody in the channel asked for says who made it (#304).
 */
export function agentLabel(agentName: string): string {
  return `:robot_face: _${escapeMrkdwn(agentName)} (agent)_`;
}

const BROADCAST = /<!(channel|here|everyone)(?:\|[^>]*)?>/gi;
// User-group mentions: `<!subteam^S0123>` or `<!subteam^S0123|@eng>`.
const SUBTEAM = /<!subteam\^[A-Za-z0-9]+(?:\|([^>]*))?>/gi;

/**
 * Turn `<!channel>` / `<!here>` / `<!everyone>` and user-group mentions
 * (`<!subteam^S…|@eng>`) into inert text (a zero-width space after the `@`).
 */
export function neutralizeBroadcasts(s: string): string {
  return s
    .replace(BROADCAST, (_m, kind: string) => `@​${kind.toLowerCase()}`)
    .replace(SUBTEAM, (_m, label: string | undefined) => `@​${(label ?? "team").replace(/^@/, "").replace(/[<>&]/g, "")}`);
}

/**
 * The agent attribution as plain text, for timeline entries. Broadcasts are
 * defused because timeline text can be replayed into Slack (catch-ups, summaries).
 */
export function agentPlainLabel(agentName: string): string {
  return `${neutralizeBroadcasts(agentName)} (agent)`;
}
