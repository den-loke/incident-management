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

const BROADCAST = /<!(channel|here|everyone)(?:\|[^>]*)?>/gi;

/** Turn `<!channel>` / `<!here>` / `<!everyone>` into inert `@channel` text. */
export function neutralizeBroadcasts(s: string): string {
  return s.replace(BROADCAST, (_m, kind: string) => `@​${kind.toLowerCase()}`);
}
