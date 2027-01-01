// Two commands in one @mention (#543). A mention does one thing: the classifier
// returns a single action. The rest used to be dropped without a word, so a team
// could believe "set severity to sev1 and post an update: …" had raised the
// severity. This reads the explicit commands from the text as typed, so the bot
// can say which ones it did not do. It never carries anything out.
//
// Deliberately narrow: only a complete, imperative command at the start of a
// clause counts ("…, and set severity to sev1"), not talk about one ("we set
// severity to sev1", "if it gets worse, page @A").

import { parseSeverity, severityCode, severityScheme } from "../status/severityScheme";

type CommandKind = "update" | "status" | "severity" | "escalate" | "resolve" | "route";

interface TypedCommand {
  kind: CommandKind;
  /** What to tell the asker was not done. */
  undone: string;
  /** How to send it on its own. */
  send: string;
  /** For update: the text after the colon, as typed. */
  body?: string;
  /** Where the command starts and ends in the text. */
  start: number;
  end: number;
}

const IT = String.raw`(?:(?:it|this|the\s+incident)\s+)?`;
const CHANGE = "(?:set|change|move|switch|update|raise|lower|bump|drop|upgrade|downgrade|make)";
const LEVEL = String.raw`(sev(?:erity)?[\s-]?\d|p\d)\b`;
/** A bare level ("set sev to 3", #631), only straight after the joining word: "drop severity 2 notches" names no level. */
const LEVEL_OR_NUMBER = String.raw`(sev(?:erity)?[\s-]?\d|p\d|(?<=(?:\bto|\bas|:|=)\s*)\d)\b`;
const STATUS = String.raw`(investigating|identified|monitoring)\b`;

/** The start of a clause: the start of the text, or after punctuation or a joining word. */
const CLAUSE = String.raw`(?:^|[,;:.!?]\s+|\n\s*|&\s*|\b(?:and|then|also|plus)\s+)(?:(?:and|then|also|plus|please|pls|can\s+you|could\s+you)[\s,]+)*`;

const COMMANDS: [CommandKind, string][] = [
  ["severity", String.raw`${CHANGE}\s+(?:the\s+)?(?:incident\s+)?(?:severity|sev)\s*(?:to|as|:|=)?\s*${LEVEL_OR_NUMBER}`],
  ["severity", String.raw`${CHANGE}\s+(?:it|this|the\s+incident)\s+(?:to\s+|a\s+)?${LEVEL}`],
  ["severity", String.raw`(?:this|it)(?:\s+is|['’]s)\s+(?:an?\s+)?${LEVEL}`],
  ["status", String.raw`${CHANGE}\s+(?:the\s+)?(?:incident\s+)?status\s*(?:to|as|:|=)?\s*${STATUS}`],
  ["status", String.raw`(?:mark|set|move)\s+${IT}(?:as|to)\s+${STATUS}`],
  ["resolve", String.raw`(?:resolve\s+(?:it|this|the\s+incident)|request\s+(?:a\s+)?resolve|(?:mark|set)\s+${IT}(?:as|to)\s+(?:resolved|closed)|${CHANGE}\s+(?:the\s+)?status\s+(?:to\s+)?(?:resolved|closed))\b`],
  ["route", String.raw`(?:make|set|switch|change)\s+(?:it|this|the\s+incident|the\s+route)\s+(?:to\s+)?(?:support[\s-]only|full\s+response)\b`],
  ["escalate", String.raw`(?:escalate\s+(?:this\s+|it\s+)?to|page|pull\s+in)\s+<(?:@|!subteam\^)`],
  ["update", String.raw`(?:(?:post|send|add|give)\s+(?:an?\s+|the\s+)?(?:(?:status|incident)\s+)?update\b|(?:incident\s+)?update(?=\s*:))(?:\s*:\s*([\s\S]*\S))?`],
];

/** "resolve" with no object. "resolve the dns issue" is work for a person, not a command to the bot. */
const BARE_RESOLVE = String.raw`resolve(?=\s*(?:$|[.,;!&\n]|(?:and|then|also|plus|please|pls|now)\b))`;

/** A clause about later, or about what someone else will do, is not a command to the bot. */
const LATER = /\b(?:if|when|once|unless|after|will|should|going\s+to)\b|['’]ll\b/i;

/**
 * Longer than this is pasted output, not two commands. The patterns take
 * quadratic time on long runs of whitespace or joining words, and a Slack
 * message can be 40,000 characters.
 */
const MAX_LENGTH = 3000;

/** The severity a typed level names; a bare number is a level of the scheme in use. */
function typedSeverity(value: string) {
  const v = value.toLowerCase();
  if (/^\d$/.test(v)) return parseSeverity(`${severityScheme() === "sev" ? "sev" : "p"}${v}`);
  return parseSeverity(v.replace(/^sev(?:erity)?[\s-]?/, "sev"));
}

/** The explicit commands in a message, with the bot mention already stripped, in the order typed. */
function typedCommands(text: string): TypedCommand[] {
  const found: TypedCommand[] = [];
  if (text.length > MAX_LENGTH) return found;
  // Every command matched, with the joining words before it, even one naming a level that doesn't exist.
  const spans: { from: number; end: number }[] = [];
  for (const [kind, pattern] of COMMANDS) {
    for (const m of text.matchAll(new RegExp(`(${CLAUSE})${pattern}`, "gi"))) {
      const sentence = text.slice(0, m.index).split(/[.!?;\n]\s*/).pop() ?? "";
      if (LATER.test(sentence)) continue;
      // "this is sev1" is a command at the start of a message, and only talk later on.
      if (m.index > 0 && /^(?:this|it)\b/i.test(m[0].slice(m[1].length))) continue;
      const value = m[2];
      spans.push({ from: m.index, end: m.index + m[0].length });
      const at = { kind, start: m.index + m[1].length, end: m.index + m[0].length };
      switch (kind) {
        case "severity": {
          const sev = typedSeverity(value);
          if (!sev) break;
          const code = severityCode(sev);
          found.push({ ...at, undone: `the severity was not set to ${code}`, send: `set severity to ${code}` });
          break;
        }
        case "status":
          found.push({ ...at, undone: `the status was not set to ${value.toLowerCase()}`, send: `set status to ${value.toLowerCase()}` });
          break;
        case "escalate":
          // Never name them: a mention in the reply would notify them.
          found.push({ ...at, undone: "nobody was paged", send: "escalate to @name" });
          break;
        case "resolve":
          found.push({ ...at, undone: "resolve was not requested", send: "resolve" });
          break;
        case "route":
          found.push({ ...at, undone: "the response type was not changed", send: /support/i.test(m[0].slice(m[1].length)) ? "support only" : "needs engineering" });
          break;
        case "update":
          found.push({ ...at, undone: "the update was not posted", send: "update: your text", body: value });
          break;
      }
    }
  }
  // A bare "resolve" counts only right next to another command (#631): in
  // "restart the db, then resolve" it is talk about the work.
  for (const m of text.matchAll(new RegExp(`(${CLAUSE})${BARE_RESOLVE}`, "gi"))) {
    const start = m.index + m[1].length;
    const end = m.index + m[0].length;
    // An escalate match stops inside the mention, so the rest of it may come first.
    const follows = spans.some((s) => s.end <= m.index && /^(?:[^\s<>]*>)?\s*$/.test(text.slice(s.end, m.index)));
    const leads = m.index === 0 && spans.some((s) => s.from >= end && !text.slice(end, s.from).trim());
    if (follows || leads) found.push({ kind: "resolve", start, end, undone: "resolve was not requested", send: "resolve" });
  }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * The note for a status change sent with an update ("set status to identified
 * and update: found it"): the change posts its note as the update, so the
 * update's own text is the note. A note of its own is kept as it is.
 */
export function statusNote(text: string, note: string | undefined): string | undefined {
  const bare = !note?.trim() || /^(?:(?:and|then|also|plus|please)\s+)*(?:(?:post|send|add|give)\s+)?(?:an?\s+|the\s+)?(?:(?:status|incident)\s+)?update\s*:/i.test(note.trim());
  const body = bare ? typedCommands(text).find((c) => c.kind === "update" && c.body)?.body : undefined;
  return body ?? note;
}

/** Did the posted note carry this update? Compared loosely: a model may trim it or change its punctuation. */
function carries(note: string, body: string): boolean {
  const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const [n, b] = [plain(note), plain(body)];
  return n !== "" && (n.includes(b) || b.includes(n));
}

/** Is this text nothing but a command to the bot ("and set status to identified")? Then it is no message to a person. */
export function isOnlyCommand(text: string): boolean {
  const t = text.trim().replace(/[\s.!]+$/, "");
  if (/^(?:(?:and|then|also|plus|please|pls)[\s,]+)*resolve$/i.test(t)) return true;
  return typedCommands(t).some((c) => c.kind !== "update" && c.end === t.length && /^(?:(?:and|then|also|plus|please|pls)[\s,]*)*$/i.test(t.slice(0, c.start)));
}

/**
 * What to tell the asker when their message held more commands than the one that
 * was handled, or undefined when nothing was left out. `handled` is the action
 * the bot dealt with (done, or refused with its own reply); `postedNote` is the
 * note a status change posted.
 */
export function leftOutNotice(text: string, handled: string, postedNote = ""): string | undefined {
  const left = typedCommands(text).filter(
    (c, i, all) =>
      c.kind !== handled &&
      // A status change posts its note as an update, so that one is done too.
      !(c.kind === "update" && handled === "status" && (!c.body || carries(postedNote, c.body))) &&
      all.findIndex((o) => o.kind === c.kind) === i,
  );
  if (left.length === 0) return undefined;
  const undone = left.map((c) => c.undone);
  const list = undone.length === 1 ? undone[0] : `${undone.slice(0, -1).join(", ")} and ${undone[undone.length - 1]}`;
  return `I do one thing per message, so ${list}. Send ${left.length === 1 ? "that" : "each"} separately: ${left.map((c) => `\`${c.send}\``).join(", ")}.`;
}

/**
 * The reply when the classifier couldn't pick one action from a message holding
 * several commands: none was done, so name them all (#631). Undefined when the
 * message holds fewer than two.
 */
export function noneDoneNotice(text: string): string | undefined {
  const kinds = new Set(typedCommands(text).map((c) => c.kind));
  return kinds.size > 1 ? leftOutNotice(text, "none") : undefined;
}

/** "both incidents", "all of the open incidents", "every incident". */
const SEVERAL = String.raw`(?:(?:both|all)(?:\s+of)?(?:\s+(?:the|these|those|our|two|three|other|open|active|ongoing|current|live)){0,3}\s+incidents|(?:every|each)(?:\s+(?:open|active|ongoing|current|live))?\s+incident)\b`;
/** The incidents without the word: "both", "both of them", "all of these", "them both" (#769). */
const BOTH = String.raw`(?:(?:both|all)\s+of\s+(?:them|these|those)|them\s+(?:both|all)|both)`;
/** What a command sets them to. Needed after BOTH, so "make both of these components bigger" is not one. */
const NEW_VALUE = String.raw`(?:(?:to|as)\b|(?:an?\s+)?${LEVEL}|${STATUS}|(?:resolved|closed)\b|support[\s-]only\b|full\s+response\b)`;
/** The same clause starts as CLAUSE, except after a colon: that text is a note, not a command. */
const NOT_NOTE = CLAUSE.replace("[,;:.!?]", "[,;.!?]");
const CLAUSE_END = String.raw`\s*(?:$|[,;.!?\n]|(?:and|then|also|plus|please|pls|now)\b)`;

const SEVERAL_COMMANDS: string[] = [
  // "set both incidents to sev2", "raise the severity of all incidents", "resolve every incident"
  String.raw`${NOT_NOTE}(?:${CHANGE}|mark|resolve|close|escalate)\s+(?:(?:the\s+)?(?:severity|sev|status|response|route)\s+(?:of|for|on|in)\s+)?${SEVERAL}`,
  // "set both to sev2", "make both of them sev2", "mark them both as identified", "raise the severity of both to sev1"
  String.raw`${NOT_NOTE}(?:${CHANGE}|mark|escalate)\s+(?:(?:the\s+)?(?:severity|sev|status|response|route)\s+(?:of|for|on|in)\s+)?${BOTH}\s+${NEW_VALUE}`,
  // "resolve both", "close all of them", "raise the severity of both of them"
  String.raw`${NOT_NOTE}(?:resolve|close|escalate|${CHANGE}\s+(?:the\s+)?(?:severity|sev)\s+(?:of|for|on|in))\s+${BOTH}${CLAUSE_END}`,
  // "set severity to sev2 on both incidents", "page @A for both of them"
  String.raw`${NOT_NOTE}(?:${CHANGE}|mark|request|escalate|page|pull\s+in)\s[^,;:.!?\n]{1,120}?\s(?:on|for|in|across)\s+(?:${SEVERAL}|${BOTH})${CLAUSE_END}`,
  // "both incidents are now monitoring", only as the whole start of the message
  String.raw`^${SEVERAL}\s+(?:are|is|should\s+be)\s+(?:now\s+)?(?:${STATUS}|resolved\b|${LEVEL}|support[\s-]only\b)`,
];

/**
 * Does a command ask for more than one incident without naming them (#751)?
 * A command only ever changes its own channel's incident, so the asker must be
 * told the others were left alone. Text after "update:" is the responder's own
 * record and never counts, nor does "both" about something else ("both regions
 * are down"). Expects the bot mention already stripped.
 */
export function asksForSeveralIncidents(text: string): boolean {
  if (text.length > MAX_LENGTH) return false;
  const command = text.split(/\bupdate\s*:/i)[0].trim();
  return SEVERAL_COMMANDS.some((p) => new RegExp(p, "i").test(command));
}

/** "the other incident", "the other one": a different incident that is not named by id. */
const OTHER = String.raw`(?:the\s+)?other\s+(?:(?:open|active|ongoing|current|live)\s+)?(?:incident|one)\b`;

const OTHER_COMMANDS: string[] = [
  // "set the other incident to sev2", "mark the other one as identified", "resolve the other incident"
  String.raw`${NOT_NOTE}(?:${CHANGE}|mark|resolve|close|escalate|request\s+(?:a\s+)?resolve\s+(?:for|on|of))\s+(?:(?:the\s+)?(?:severity|sev|status|response|route)\s+(?:of|for|on|in)\s+)?${OTHER}`,
  // "set severity to sev2 on the other incident", "page @A for the other one"
  String.raw`${NOT_NOTE}(?:${CHANGE}|mark|request|escalate|page|pull\s+in)\s[^,;:.!?\n]{1,120}?\s(?:on|for|in|across)\s+${OTHER}${CLAUSE_END}`,
  // "summarize the other incident", "give me a summary of the other one" (#785)
  String.raw`${NOT_NOTE}(?:summari[sz]e|sum\s+up|recap|give\s+me\s+(?:an?\s+|the\s+)?(?:summary|recap)\s+of|(?:an?\s+|the\s+)?(?:summary|recap)\s+of)\s+${OTHER}`,
  // "cancel the resolve for the other incident", "don't resolve the other one yet" (#784)
  String.raw`${NOT_NOTE}(?:(?:cancel|withdraw|abort|stop)\s+(?:the\s+|that\s+|this\s+)?(?:resolve|resolution|resolving)(?:\s+request)?\s+(?:for|on|of|to)|(?:don'?t|do\s+not)\s+resolve)\s+${OTHER}`,
];

/**
 * Does a command act on "the other incident" without naming it (#768)? A
 * command only ever applies to its own channel's incident, so doing it here
 * would change the wrong one. Text after "update:" is the responder's own
 * record and never counts. Expects the bot mention already stripped.
 */
export function asksForTheOtherIncident(text: string): boolean {
  if (text.length > MAX_LENGTH) return false;
  const command = text.split(/\bupdate\s*:/i)[0].trim();
  return OTHER_COMMANDS.some((p) => new RegExp(p, "i").test(command));
}
