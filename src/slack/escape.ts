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
 * Undo Slack's `&amp;` in a BODY people typed (update, resolve note, escalation
 * message) so "A & B" is stored as typed, not as "A &amp; B" (#361). Unlike
 * unescapeSlackText, `&lt;` and `&gt;` are left alone: bodies go back to Slack
 * with only neutralizeBroadcasts, and they may carry real `<@U…>` / `<#C…>`
 * tokens. An `&amp;` that would turn into an entity (a typed "&lt;", sent as
 * "&amp;lt;") is kept as is, so decoding never creates a `<` or `>` in Slack.
 * A bare `&` is safe in mrkdwn (web-typed updates already reach Slack that way).
 */
export function unescapeSlackAmp(s: string): string {
  return s.replace(/&amp;(?!(?:lt|gt|amp);)/g, "&");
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
 * For update text from the web page, `/incident update` and MCP agents (#634):
 * a mention becomes plain text (`<@U123>` -> `@U123`, `<#C1|name>` -> `#name`)
 * so it pings nobody, and a link shows its real address (`<https://x|click>`
 * -> `click (https://x)`), so a label can't hide where it goes.
 * Broadcasts are defused as well. The app's own author prefix is added after.
 */
export function defuseUpdateMarkup(s: string): string {
  return neutralizeBroadcasts(
    s
      .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, "@$1")
      .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, name?: string) => `#${name || id}`)
      .replace(/<((?:https?:\/\/|mailto:)[^>|\s]*)\|([^>]*)>/gi, (_m, url: string, label: string) =>
        label && label !== url ? `${label} (${url})` : url,
      )
      .replace(/<((?:https?:\/\/|mailto:)[^>\s]*)>/gi, "$1"),
  );
}

/**
 * Who made a change through MCP (#382): an agent, by its free-text name, or a
 * person signed in through Claude, by Slack id. A person is a separate shape,
 * not a string, so no agent name can pass itself off as someone's mention.
 */
export type ChangeBy = string | { slackUserId: string };

const SLACK_USER_ID = /^[UW][A-Z0-9]{2,}$/;

/** The Slack (mrkdwn) form: an agent's robot label, or a person's mention. */
export function changeByLabel(by: ChangeBy): string {
  if (typeof by === "string") return agentLabel(by);
  return SLACK_USER_ID.test(by.slackUserId) ? `<@${by.slackUserId}> (via Claude)` : "someone (via Claude)";
}

/** The timeline (plain text) form. Timeline text names people as mentions too. */
export function changeByPlainLabel(by: ChangeBy): string {
  if (typeof by === "string") return agentPlainLabel(by);
  return changeByLabel(by);
}

/**
 * The agent attribution as plain text, for timeline entries. Broadcasts are
 * defused because timeline text can be replayed into Slack (catch-ups, summaries),
 * and user mentions are flattened to "@U…" so an agent's free-text name can't
 * render as a person on the timeline (#382).
 */
export function agentPlainLabel(agentName: string): string {
  const flat = agentName.replace(/<(@[UW][A-Z0-9]+)(?:\|[^>]*)?>/g, "$1");
  return `${neutralizeBroadcasts(flat)} (agent)`;
}

// A fenced block (``` … ```) or an inline code span (` … `): left untouched.
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

/**
 * Turn Markdown emphasis a model writes into Slack mrkdwn (#451): `**bold**`
 * and `__bold__` become `*bold*`, `~~struck~~` becomes `~struck~`. Slack shows
 * double markers literally. Code spans and fenced blocks are left as written.
 * For AI-written text posted to Slack (question answers, catch-ups).
 */
export function markdownToMrkdwn(s: string): string {
  const convert = (t: string) =>
    t
      .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "*$1*")
      .replace(/(^|[^\w_])__(?=\S)([^\n]*?\S)__(?![\w_])/g, "$1*$2*")
      .replace(/~~(?=\S)([^\n]*?\S)~~/g, "~$1~");
  let out = "";
  let last = 0;
  for (const m of s.matchAll(CODE)) {
    out += convert(s.slice(last, m.index)) + m[0];
    last = m.index! + m[0].length;
  }
  return out + convert(s.slice(last));
}
