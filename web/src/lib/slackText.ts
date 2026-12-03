// Slack mrkdwn → display segments for the web UI (#159).
//
// Incident timelines and the channel conversation are stored as Slack mrkdwn,
// so the web page used to show `:white_check_mark: *Incident resolved.*` and
// `<@U…>` as typed. This turns that text into plain segments the UI renders:
// mentions become names, common emoji shortcodes become emoji, links keep their
// label, and *bold* / _italic_ / ~strike~ / `code` become flags on a segment.
//
// Pure and dependency-free so the Worker test suite can cover it directly.

/** A run of text with the formatting Slack would apply to it. */
export interface SlackSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
}

/** Shortcodes the app itself posts, plus the ones people commonly type. Unknown
 * shortcodes stay as typed (workspace custom emoji have no Unicode form). */
const EMOJI: Record<string, string> = {
  "+1": "👍",
  "-1": "👎",
  thumbsup: "👍",
  thumbsdown: "👎",
  white_check_mark: "✅",
  heavy_check_mark: "✔️",
  ballot_box_with_check: "☑️",
  x: "❌",
  no_entry: "⛔",
  no_entry_sign: "🚫",
  rotating_light: "🚨",
  warning: "⚠️",
  fire: "🔥",
  eyes: "👀",
  wrench: "🔧",
  hammer_and_wrench: "🛠️",
  memo: "📝",
  mag: "🔍",
  mag_right: "🔎",
  loudspeaker: "📢",
  mega: "📣",
  satellite_antenna: "📡",
  robot_face: "🤖",
  repeat: "🔁",
  arrows_counterclockwise: "🔄",
  hourglass_flowing_sand: "⏳",
  hourglass: "⌛",
  earth_asia: "🌏",
  earth_americas: "🌎",
  earth_africa: "🌍",
  globe_with_meridians: "🌐",
  rocket: "🚀",
  tada: "🎉",
  bulb: "💡",
  pushpin: "📌",
  link: "🔗",
  lock: "🔒",
  bell: "🔔",
  calendar: "📅",
  clock1: "🕐",
  alarm_clock: "⏰",
  stopwatch: "⏱️",
  construction: "🚧",
  information_source: "ℹ️",
  question: "❓",
  exclamation: "❗",
  heavy_exclamation_mark: "❗",
  red_circle: "🔴",
  large_orange_circle: "🟠",
  large_yellow_circle: "🟡",
  large_green_circle: "🟢",
  large_blue_circle: "🔵",
  white_circle: "⚪",
  black_circle: "⚫",
  green_heart: "💚",
  heart: "❤️",
  pray: "🙏",
  raised_hands: "🙌",
  wave: "👋",
  ok_hand: "👌",
  thinking_face: "🤔",
  slightly_smiling_face: "🙂",
  smile: "😄",
  sweat_smile: "😅",
  scream: "😱",
  chart_with_upwards_trend: "📈",
  chart_with_downwards_trend: "📉",
  bar_chart: "📊",
  package: "📦",
  sos: "🆘",
  zap: "⚡",
  boom: "💥",
  bug: "🐛",
  sparkles: "✨",
  speech_balloon: "💬",
  telephone_receiver: "📞",
  pager: "📟",
  credit_card: "💳",
  moneybag: "💰",
  shield: "🛡️",
  hospital: "🏥",
  ambulance: "🚑",
  stop_sign: "🛑",
  checkered_flag: "🏁",
  arrow_right: "➡️",
  arrow_up: "⬆️",
  arrow_down: "⬇️",
  point_right: "👉",
  new: "🆕",
};

/** Replace `:shortcode:` with its emoji where we know it. */
export function replaceEmoji(text: string): string {
  return text.replace(/:([a-z0-9_+\-]+):/g, (m, code: string) => EMOJI[code] ?? m);
}

/**
 * Resolve Slack's angle-bracket entities to plain text: `<@U…>` → "@Name"
 * (falling back to "@<id>"), `<#C…|label>` → "#label", `<!here>` → "@here",
 * `<https://x|label>` → "label", `<https://x>` → the URL. Then decode the three
 * HTML entities Slack escapes.
 */
export function resolveEntities(text: string, names?: Record<string, string>): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_m, id: string) => `@${names?.[id] ?? id}`)
    .replace(/<#(C[A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, _id: string, label?: string) => `#${label || "channel"}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, (_m, w: string) => `@${w}`)
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_m, label?: string) => label || "@team")
    .replace(/<((?:https?|mailto):[^|>]+)(?:\|([^>]*))?>/g, (_m, url: string, label?: string) => label || url)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const MARK: Record<string, keyof Omit<SlackSegment, "text">> = {
  "*": "bold",
  _: "italic",
  "~": "strike",
  "`": "code",
};

// A marker pair Slack would format: opened at a word boundary, hugging
// non-space text on both sides, closed before a word boundary. `snake_case`
// and `2*3*4` stay literal.
const FORMAT_RE = /(?<![A-Za-z0-9*_~`])([*_~`])(?=\S)([^\n]*?\S)\1(?![A-Za-z0-9*_~`])/g;

function splitFormatting(text: string, inherited: Omit<SlackSegment, "text">): SlackSegment[] {
  const out: SlackSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(FORMAT_RE)) {
    const start = m.index ?? 0;
    if (start > last) out.push({ text: text.slice(last, start), ...inherited });
    const flags = { ...inherited, [MARK[m[1]]]: true };
    // Code is literal; everything else may nest (e.g. *bold _and italic_*).
    if (m[1] === "`") out.push({ text: m[2], ...flags });
    else out.push(...splitFormatting(m[2], flags));
    last = start + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), ...inherited });
  return out;
}

/** Slack mrkdwn → display segments (names resolved, emoji replaced, formatting flagged). */
export function slackToSegments(text: string, names?: Record<string, string>): SlackSegment[] {
  if (!text) return [];
  return splitFormatting(replaceEmoji(resolveEntities(text, names)), {});
}

/** The same text with formatting markers dropped (for places that need a string). */
export function slackToPlain(text: string, names?: Record<string, string>): string {
  return slackToSegments(text, names).map((s) => s.text).join("");
}
