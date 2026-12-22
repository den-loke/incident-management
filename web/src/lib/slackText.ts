// Slack mrkdwn → display segments for the web UI (#159).
//
// Incident timelines and the channel conversation are stored as Slack mrkdwn,
// so the web page used to show `:white_check_mark: *Incident resolved.*` and
// `<@U…>` as typed. This turns that text into plain segments the UI renders:
// mentions become names, common emoji shortcodes become emoji, links keep their
// label, and *bold* / _italic_ / ~strike~ / `code` become flags on a segment.
// Links (`<https://x|label>`, `<https://x>` and bare `https://x`) keep their
// URL as `href` on the segment so the page can render a real anchor (#529);
// only http(s) and mailto URLs ever become links. Schemes match in any case
// (`HTTPS://x` is a link in Slack too, #531).
//
// Pure and dependency-free so the Worker test suite can cover it directly.

/** A run of text with the formatting Slack would apply to it. */
export interface SlackSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  /** Link target; only ever an http(s) or mailto URL (#529). */
  href?: string;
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
    .replace(/<((?:https?|mailto):[^|>]+)(?:\|([^>]*))?>/gi, (_m, url: string, label?: string) => label || url)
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

// Links are swapped for one private-use placeholder character each before the
// text is resolved and formatted, so a URL's own `_` or `*` can't be read as
// formatting and a link inside *bold* stays bold. U+E000–U+F8FF, stripped from
// the input first so typed text can never forge a placeholder.
const PUA_BASE = 0xe000;
const PUA_MAX = 0xf8ff - PUA_BASE;
const PUA_RE = /[\ue000-\uf8ff]/g;
const LINK_ENTITY_RE = /<((?:https?|mailto):[^|>\s]+)(?:\|([^>]*))?>/gi;
// A bare URL in the text; trailing sentence punctuation is not part of it.
const BARE_URL_RE = /\bhttps?:\/\/[^\s<>]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?'")\]]+$/;

interface Link {
  href: string;
  label: string;
}

function decodeAmp(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Only http(s) and mailto URLs are ever linked; anything else stays text. */
function safeHref(url: string): string | undefined {
  const u = decodeAmp(url).trim();
  return /^(?:https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(u) ? u : undefined;
}

/** Replace links with placeholders; returns the text and the links in order. */
function extractLinks(text: string, names?: Record<string, string>): { text: string; links: Link[] } {
  const links: Link[] = [];
  const hold = (href: string | undefined, label: string, original: string): string => {
    if (!href || links.length > PUA_MAX) return original;
    links.push({ href, label });
    return String.fromCharCode(PUA_BASE + links.length - 1);
  };
  let out = text
    .replace(PUA_RE, "")
    .replace(LINK_ENTITY_RE, (m, url: string, label?: string) => {
      const shown = label ? replaceEmoji(resolveEntities(label, names)) : decodeAmp(url);
      return hold(safeHref(url), shown, m);
    });
  out = out.replace(BARE_URL_RE, (m) => {
    const trail = m.match(TRAILING_PUNCT_RE)?.[0] ?? "";
    const url = trail ? m.slice(0, -trail.length) : m;
    if (!/^https?:\/\/[^/?#]/i.test(url)) return m;
    return hold(safeHref(url), decodeAmp(url), url) + trail;
  });
  return { text: out, links };
}

/** Split segments back out around link placeholders, keeping their formatting. */
function restoreLinks(segs: SlackSegment[], links: Link[]): SlackSegment[] {
  if (links.length === 0) return segs;
  const out: SlackSegment[] = [];
  for (const seg of segs) {
    let buf = "";
    for (const ch of seg.text) {
      const i = ch.charCodeAt(0) - PUA_BASE;
      const link = ch.length === 1 && i >= 0 && i < links.length ? links[i] : undefined;
      if (!link) {
        buf += ch;
        continue;
      }
      if (buf) out.push({ ...seg, text: buf });
      buf = "";
      out.push({ ...seg, text: link.label, href: link.href });
    }
    if (buf) out.push({ ...seg, text: buf });
  }
  return out;
}

/** Slack mrkdwn → display segments (names resolved, emoji replaced, formatting
 * flagged, links carrying their `href`). */
export function slackToSegments(text: string, names?: Record<string, string>): SlackSegment[] {
  if (!text) return [];
  const { text: held, links } = extractLinks(text, names);
  return restoreLinks(splitFormatting(replaceEmoji(resolveEntities(held, names)), {}), links);
}

/** The same text with formatting markers dropped (for places that need a string). */
export function slackToPlain(text: string, names?: Record<string, string>): string {
  return slackToSegments(text, names).map((s) => s.text).join("");
}
