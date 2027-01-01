/// <reference types="@cloudflare/workers-types" />
// Conversational control — map a natural-language @-mention to an incident
// action. See ROADMAP.md → "Conversational control". This is a THIRD surface
// (alongside slash commands + the button panel): `@Incident Management update
// please` → post an update; "set status to identified"; "escalate to @alice";
// "what's the summary?"; "resolve". The classifier maps text → a structured
// intent; the router dispatches it through the SHARED command functions so all
// three surfaces drive one path.
//
// Injectable (like the Summarizer): the real impl uses OpenAI JSON-mode; the
// fake is deterministic keyword rules so tests never touch the network.

import { parseSeverity, selectableSeverities, severityCode, severityScheme } from "../status/severityScheme";
import type { Env } from "../env";
import { visibleText } from "./visibleText";
import { defuseUpdateMarkup } from "../slack/escape";
import { isOnlyCommand } from "./otherCommands";
import { recordAiCall } from "../ai/usage";
import { fastModel, noReasoning } from "../ai/models";
import { isRoutingPath, type IncidentStatus, type IncidentSeverity, type RoutingPath } from "../status/types";
import { buildClient, setClientOverride } from "../clients/deps";

export type IntentAction =
  | "update" // post a status update (text = body)
  | "status" // advance lifecycle status
  | "severity" // change severity
  | "escalate" // page a specific user
  | "summarize" // summarize the incident so far
  | "resolve" // request resolution (joint sign-off)
  | "route" // change the route: support (no Engineering) / internal / external (#202)
  | "unknown"; // couldn't map — reply with help

export interface Intent {
  action: IntentAction;
  /** For update: the update body. For escalate: the trailing message. */
  text?: string;
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  /** For escalate: everyone to page, as Slack user ids (#541). */
  targets?: string[];
  /** For escalate: people mentioned who are not being paged; the asker is told. */
  others?: string[];
  /** For route: the new route. */
  routing_path?: RoutingPath;
}

export interface IntentClassifier {
  classify(text: string): Promise<Intent>;
}

const OPENAI_API = "https://api.openai.com/v1/chat/completions";
const STATUSES = ["investigating", "identified", "monitoring"] as const;

/** Strip a leading bot mention (`<@U…>`), leaving the instruction text. */
export function stripMention(text: string): string {
  return text.replace(/^\s*<@[A-Z0-9_]+>\s*/i, "").trim();
}

/**
 * "cancel the resolve", "don't resolve" (#722): asks to drop a pending resolve
 * request. The classifier has no such action, so the router handles it directly.
 */
export function isCancelResolveCommand(raw: string): boolean {
  const text = stripMention(raw).trim().toLowerCase();
  if (!text || text.endsWith("?")) return false;
  if (/\b(cancel|withdraw|abort|stop) (the |that |this |my |our )?(resolve|resolution|resolving)\b/.test(text)) return true;
  return /^(please )?(don'?t|do not) resolve\b/.test(text);
}

/**
 * Is this mention a question to the bot rather than an instruction? "what is
 * the current status and who is leading?" is a question, even when a classifier
 * labels it `summarize`: the asker wants an answer addressed to them, not an
 * unaddressed summary posted to the channel (#171).
 */
export function isQuestion(raw: string): boolean {
  const text = stripMention(raw).trim().toLowerCase();
  if (!text) return false;
  if (text.endsWith("?")) return true;
  return /^(what|what's|whats|who|who's|whos|when|where|why|how|which|is|are|has|have|was|were|do|does|did|any|anything)\b/.test(text);
}

/** "summarize INC-2", "give me a summary of ...", "recap ...": a request to read, not a command (#785). */
export function isSummaryRequest(raw: string): boolean {
  const text = stripMention(raw).trim().toLowerCase();
  return /^(?:(?:please|pls|can you|could you)\s+)*(?:summari[sz]e|sum\s+up|recap|give\s+me\s+(?:an?\s+|the\s+)?(?:summary|recap)|(?:an?\s+|the\s+)?(?:summary|recap)\s+of)\b/.test(text);
}

/** A question about "the other incident" / "the other one", which names no id (#785). */
export function asksAboutTheOtherIncident(raw: string): boolean {
  const text = stripMention(raw).trim().toLowerCase();
  return isQuestion(raw) && /\bthe\s+other\s+(?:(?:open|active|ongoing|current|live)\s+)?(?:incident|one)\b/.test(text);
}

/**
 * "bump it up one level", "raise the severity by one", "downgrade the severity
 * one notch", "lower the severity" (#723): a severity change relative to the
 * current one, with no level named. +1 is one level worse, -1 one level better,
 * null when the text is not such a request. A message naming a level, or a
 * question, is left to the classifier.
 */
export function relativeSeverityStep(raw: string): 1 | -1 | null {
  const text = stripMention(raw).trim().toLowerCase();
  if (!text || text.endsWith("?") || isQuestion(raw)) return null;
  if (severityInText(text) || /\b(?:set|make|change)\b/.test(text)) return null;
  const up = /\b(?:bump|raise|increase|up(?:grade)?|escalate|worsen|push)\b/.test(text);
  const down = /\b(?:down|lower|reduce|decrease|downgrade|drop|de-?escalate|bump down|dial down)\b/.test(text);
  if (up === down) return null;
  const about = /\b(?:the |its |our )?(?:severity|sev|level|priority)\b/.test(text) || /\b(?:it|this|incident)\b/.test(text);
  const amount = /\b(?:up|down)\b|\b(?:by )?(?:one|1|a)\b|\b(?:level|notch|step|tier)\b|\bseverity\b/.test(text);
  if (!about || !amount) return null;
  if (/\bescalate\b/.test(text) && !/\bseverity\b/.test(text)) return null; // "escalate to @x" pages someone
  return up ? 1 : -1;
}

/**
 * The severity one step from `current` in the current scheme, worst first, or
 * null when it is already at that end of the scale.
 */
export function stepSeverity(current: IncidentSeverity | null | undefined, step: 1 | -1): IncidentSeverity | null {
  const levels = selectableSeverities();
  const rank = levels.indexOf(current as IncidentSeverity);
  if (rank < 0) return null;
  return levels[rank - step] ?? null;
}

/**
 * A question about the OTHER open incidents, asked without naming one ("what
 * other incidents are open right now?", "are there any other open incidents?",
 * "is anything else going on?"). Inside an incident channel this is answered
 * with the list of open incidents rather than from this incident's record,
 * which knows nothing about the others (#299). A question about this incident
 * ("is this incident still open?") does not match.
 */
export function isOtherIncidentsQuestion(raw: string): boolean {
  if (!isQuestion(raw)) return false;
  const text = stripMention(raw).trim().toLowerCase();
  if (/\binc[\s_-]?\d+\b/.test(text)) return false;
  const state = "(?:open|active|ongoing|live|running|in progress|going on|happening)";
  return (
    new RegExp(`\\bother\\s+(?:${state}\\s+)?incidents?\\b`).test(text) ||
    new RegExp(`\\b(?:what|which|how many|any|are there|do we have)\\b.*\\bincidents\\b.*\\b${state}\\b`).test(text) ||
    new RegExp(`\\b(?:what|which|how many|any|are there|do we have)\\b.*\\b${state}\\s+incidents\\b`).test(text) ||
    /\b(?:anything|something)\s+else\s+(?:is\s+)?(?:open|going on|happening)\b(?!\s+(?:with|on|in|to|for)\b)/.test(text)
  );
}

/**
 * A severity level that doesn't exist ("set severity to sev7", "sev0"), or null.
 * Only SEV1-SEV3 exist; without this, "sev7" fell through to the question
 * answerer, which replied with a confusing note about documented levels (#149).
 * A message that also names a real level ("sev7, no wait, sev2") is left alone.
 */
export function invalidSeverityLevel(raw: string): string | null {
  const text = stripMention(raw).toLowerCase();
  const sev = [...text.matchAll(/\bsev(?:erity)?[\s:=-]*(?:(?:level|to)[\s:=-]*)?(\d+)\b/g)].map((m) => `sev${Number(m[1])}`);
  // In a P scheme, "P7" is a level too (#381).
  const p = severityScheme() === "sev" ? [] : [...text.matchAll(/\bp(\d+)\b/g)].map((m) => `p${Number(m[1])}`);
  const levels = [...sev, ...p];
  if (levels.length === 0) return null;
  if (levels.some((l) => parseSeverity(l))) return null;
  return levels[0].toUpperCase();
}

/** The reply to an invalid severity level (#149), naming the scheme's levels. */
export function invalidSeverityReply(level: string): string {
  const codes = selectableSeverities().map(severityCode);
  return `There's no ${level}. Severity is ${codes.slice(0, -1).join(", ")} or ${codes[codes.length - 1]}.`;
}

/**
 * The reply to a command that came back without the one thing it needs: an
 * escalate with no person, a status, severity or route with no value. Without
 * it the bot said nothing at all, which reads as "the page went out" (#453).
 * Undefined for actions that never miss a field.
 */
export function missingFieldReply(action: IntentAction): string | undefined {
  switch (action) {
    case "escalate":
      return "Who should I page? I can only page a person, not @here, a channel or a team name. Mention them, for example `escalate to @name`. Nobody was paged.";
    case "status":
      return "Which status? Say `set status to investigating`, `identified` or `monitoring`. Nothing changed.";
    case "severity": {
      const codes = selectableSeverities().map(severityCode);
      return `Which severity? Say \`set severity to ${codes[1] ?? codes[0]}\`; the levels are ${codes.slice(0, -1).join(", ")} and ${codes[codes.length - 1]}. Nothing changed.`;
    }
    case "route":
      return "Support only or needs Engineering? Say `support only` or `needs engineering`. Nothing changed.";
    default:
      return undefined;
  }
}

/**
 * A Slack user id from a model's `target`: bare (U123) or as a mention token
 * (<@U123|name>). Anything else ("here", "database team", "#infra") is not a
 * person to page and is dropped, so it can't be DMed as if it were (#453).
 */
export function userIdTarget(target: unknown): string | undefined {
  if (typeof target !== "string") return undefined;
  const t = target.trim();
  const m = /^<@([A-Z0-9_]+)(?:\|[^>]*)?>$/i.exec(t) ?? /^@?([UW][A-Z0-9_]{2,})$/.exec(t);
  return m ? m[1] : undefined;
}

/** The first severity level named in the text, in the stored form or the scheme's codes (#381). */
export function severityInText(lower: string): IncidentSeverity | undefined {
  for (const m of lower.matchAll(/\b(sev[1-4]|p[0-4])\b/g)) {
    const sev = parseSeverity(m[1]);
    if (sev) return sev;
  }
  return undefined;
}

/**
 * Who an @mention asks to page (#541): everyone named together ("@A, @B and
 * @C"), taken from the first group after the escalate verb, or the group holding
 * `picked` (the model's choice). People named elsewhere are `others`: they may
 * only be part of the message ("page @A, @B saw it first"), so they are not
 * paged. `note` is what follows the group, or a clause before the verb
 * ("db is down, page @A").
 */
export function mentionEscalateTargets(
  text: string,
  picked?: string,
): { targets: string[]; others: string[]; note: string } | null {
  const mention = "<@[A-Z0-9_]+(?:\\|[^>]*)?>";
  const joiner = "(?:[\\s,&+/]|\\b(?:and|plus|also)\\b)*";
  const ids = (s: string) => [...new Set([...s.matchAll(/<@([A-Z0-9_]+)(?:\|[^>]*)?>/gi)].map((m) => m[1]))];
  const groups = [...text.matchAll(new RegExp(`${mention}(?:${joiner}${mention})*`, "gi"))];
  if (groups.length === 0) return null;
  const verb = /\b(?:escalate|page|pull\s+in)\b/i.exec(text);
  const group =
    (picked && groups.find((g) => ids(g[0]).includes(picked))) ||
    (verb && groups.find((g) => g.index > verb.index)) ||
    groups[0];
  const targets = ids(group[0]);
  const after = text.slice(group.index + group[0].length).replace(/^[\s,:;.–—-]+/, "").replace(/^(?:in|into\s+(?:this|the\s+(?:incident|channel)))(?=[\s,:;.–—-]*$|\s*[,:;.–—-])[\s,:;.–—-]*/i, "").trim();
  const lead = text.slice(0, verb ? Math.min(verb.index, group.index) : group.index);
  const before = /^([\s\S]*\S)\s*[,:;.!–—-]\s*(?:(?:please|so|and)\s+)*$/i.exec(lead)?.[1].trim() ?? "";
  const courtesy = /^(?:(?:hey|hi|ok|okay|please|pls|thanks)[\s,]*)*[.!]*$/i;
  // Another command to the bot is not a message for the person paged (#543).
  const note = [after, before].find((s) => !courtesy.test(s) && !isOnlyCommand(s)) ?? "";
  return { targets, others: ids(text).filter((id) => !targets.includes(id)), note };
}

/**
 * Deterministic keyword classifier — the always-available fallback AND the test
 * fake. Cheap, no network. The OpenAI classifier is used when configured; this
 * covers the common phrasings and guarantees a sane intent offline.
 */
export function ruleClassify(raw: string): Intent {
  const intent = keywordIntent(raw);
  // Keywords can't tell "is it resolved?" from "resolve it". A question never
  // changes the incident (#200); it's answered instead. The model classifier
  // makes that call itself.
  const readOnly = intent.action === "unknown" || intent.action === "summarize";
  return !readOnly && isQuestion(raw) ? { action: "unknown" } : normalizeIntent(raw, intent);
}

function keywordIntent(raw: string): Intent {
  const text = stripMention(raw);
  const lower = text.toLowerCase();

  // escalate — needs a user mention; the target is NOT the leading bot mention
  // (already stripped), so any remaining <@…> is the person to page.
  if (/\bescalate\b|\bpage\b|\bpull in\b/.test(lower)) {
    const named = mentionEscalateTargets(text);
    if (named) return { action: "escalate", targets: named.targets, others: named.others, text: named.note || undefined };
  }

  // route (#202): "support only", "no engineering needed" / "needs engineering"
  if (/\b(?:needs?|need to pull in|requires?) engineering\b|\bengineering (?:is )?needed\b|\bfull response\b/.test(lower) && !/\bno engineering\b/.test(lower)) {
    return { action: "route", routing_path: "internal" };
  }
  if (/\bsupport[- ]only\b|\bno engineering\b|\bdoesn'?t need engineering\b|\bnot an engineering\b/.test(lower)) {
    return { action: "route", routing_path: "support" };
  }

  // resolve
  if (/\bresolve\b|\bresolved\b|\bclose (?:the )?incident\b/.test(lower)) {
    return { action: "resolve" };
  }

  // status — "set status to X" / "mark as X" / a bare status word
  const statusHit = STATUSES.find((s) => lower.includes(s));
  if (statusHit && /\bstatus\b|\bset\b|\bmark\b|\bmove to\b/.test(lower)) {
    // The note is whatever follows the status word ("set status to identified:
    // vendor confirmed it" → "vendor confirmed it"). Words before it are the
    // command itself ("mark this as", "please move the incident to"), never a note.
    const at = lower.indexOf(statusHit);
    const note = text.slice(at + statusHit.length).replace(/^[\s:,.;\-—–]+/, "").trim();
    return { action: "status", status: statusHit, text: note || undefined };
  }

  // severity — "set severity to sev1" / "this is sev1" / "make it P0" (#381)
  const sevHit = severityInText(lower);
  if (sevHit) {
    return { action: "severity", severity: sevHit };
  }

  // summarize / what's happening
  if (/\bsummar/.test(lower) || /what('| i)?s? (the )?(status|happening|going on|the summary)/.test(lower)) {
    return { action: "summarize" };
  }

  // update — "update please", "post an update: …", or a general instruction to update
  if (/\bupdate\b/.test(lower)) {
    // Body is any text after an "update" keyword / colon, else the whole thing.
    const afterColon = text.includes(":") ? text.slice(text.indexOf(":") + 1).trim() : "";
    const body = afterColon || text.replace(/\b(post|an?|update|please)\b/gi, "").trim();
    return { action: "update", text: body || undefined };
  }

  return { action: "unknown" };
}

/**
 * The body of an explicit "update: <body>" instruction ("@bot update: pool
 * raised, monitoring", "post an update: …"), exactly as typed. The model may
 * trim or reword its `text` field, but a responder's update is their own record
 * of what happened, so the caller uses this verbatim when present (#208).
 */
export function explicitUpdateBody(raw: string): string | undefined {
  const m = stripMention(raw).match(/^(?:please\s+)?(?:post\s+)?(?:an?\s+)?(?:incident\s+)?update\s*:\s*([\s\S]*\S)\s*$/i);
  return m ? m[1] : undefined;
}

/**
 * An "update:" instruction with nothing after the colon ("@bot update:"). It is
 * not a request to post anything, and must not become a content-free update (#237).
 */
export function isEmptyUpdateInstruction(raw: string): boolean {
  return /^(?:please\s+)?(?:post\s+)?(?:an?\s+)?(?:incident\s+)?update\s*:\s*$/i.test(stripMention(raw));
}

/**
 * An instruction to set the status to resolved or closed ("set status resolved",
 * "status: resolved", "mark as resolved", "set status to closed"). Resolving is
 * the joint resolve request, not a status change, so these start it like
 * `resolve` does. The model classifier can only return the open statuses, and
 * used to drop them to `unknown`, which the answerer turned into "I can't change
 * the incident status here" (#437). A question ("is the status resolved?") does not match.
 */
export function isResolveStatusCommand(raw: string): boolean {
  return resolveStatusNote(raw) !== null;
}

/** The note after a resolve-status command ("set status resolved: cdn purged" → "cdn purged"), "" when none, null when not one. */
function resolveStatusNote(raw: string): string | null {
  if (isQuestion(raw)) return null;
  const text = stripMention(raw).trim();
  const done = "(?:resolved|closed)";
  const m =
    new RegExp(`^(?:please\\s+)?(?:(?:set|change|move|update|switch)\\s+)?(?:the\\s+)?(?:incident(?:'s)?\\s+)?status\\s*(?:to|as|:|=|->)?\\s*${done}\\b`, "i").exec(text) ??
    new RegExp(`^(?:please\\s+)?(?:mark|set|move)\\s+(?:it\\s+|this\\s+|(?:the\\s+)?incident\\s+)?(?:as\\s+|to\\s+)?${done}\\b`, "i").exec(text);
  return m ? text.slice(m[0].length).replace(/^[\s:,.;\-—–]+/, "").trim() : null;
}

/**
 * Make a model intent safe to apply: a `status` the incident can't be set to
 * (resolved/closed) becomes the resolve request, and anything else outside the
 * open statuses is dropped to `unknown` rather than applied (#437).
 */
export function normalizeIntent(raw: string, intent: Intent): Intent {
  const note = resolveStatusNote(raw);
  if (note !== null) return { action: "resolve", text: note || undefined };
  if (intent.action === "status" && !(STATUSES as readonly string[]).includes(String(intent.status))) {
    return /^(?:resolved?|closed?)$/i.test(String(intent.status ?? "").trim()) ? { action: "resolve", text: intent.text } : { action: "unknown" };
  }
  return intent;
}

/** Real OpenAI-backed classifier (JSON mode). Falls back to rules on any error. */
export class OpenAiIntentClassifier implements IntentClassifier {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    /** Counts one model call for usage reporting (#176). Never blocks. */
    private readonly onCall: () => Promise<void> = async () => {},
  ) {}

  async classify(raw: string): Promise<Intent> {
    const text = stripMention(raw);
    await this.onCall();
    try {
      const res = await fetch(OPENAI_API, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          ...noReasoning(this.model), // quick calls: no reasoning tokens
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content:
                "You map an incident responder's instruction to a JSON intent. " +
                "Fields: action (one of update|status|severity|escalate|summarize|resolve|route|unknown), " +
                "text (string, optional — the update/escalate message; for status, only an explicit note that follows the new status, " +
                "never words of the command itself such as \"this\" in \"mark this as monitoring\"; omit when there is none), " +
                "status (investigating|identified|monitoring, optional; setting the status to resolved or closed is the resolve action, not status), " +
                `severity (${selectableSeverities().map(severityCode).join("|")}, optional; the team's severity scale, worst first), ` +
                "target (a Slack user id like U123 parsed from a <@…> mention, optional), " +
                "routing_path (support|internal|external, for route: support = Support-led, minor, no Engineering needed; " +
                "internal = Full response, needs Engineering; external = Support-led, an upstream or partner's issue). " +
                "A question asking for information (what is happening, what is the status, who is leading, how bad is it) " +
                "is unknown: it gets answered directly. Use summarize only for an explicit request to summarize or post a summary. " +
                "Respond with ONLY the JSON object.",
            },
            { role: "user", content: text },
          ],
        }),
      });
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[]; error?: unknown };
      if ((data as { error?: unknown }).error) return ruleClassify(raw);
      const parsed = JSON.parse(data.choices?.[0]?.message?.content ?? "{}") as Partial<Intent>;
      const action = (parsed.action ?? "unknown") as IntentAction;
      if (action === "escalate") {
        // The model names one person at most. Who to page, and the message,
        // come from the text itself, so a second person is never dropped (#541).
        // A target may come back bare (U123), or be missing.
        const picked = userIdTarget((parsed as { target?: unknown }).target);
        const named = mentionEscalateTargets(text, picked);
        // The model's wording only fills in for a reason the text rules can't place
        // ("we need DB hands so page @A").
        const said = typeof parsed.text === "string" && !parsed.text.includes("<@") && !isOnlyCommand(parsed.text) ? parsed.text.trim() : "";
        if (named) return normalizeIntent(raw, { action, targets: named.targets, others: named.others, text: named.note || said || undefined });
        return normalizeIntent(raw, { action, targets: picked ? [picked] : undefined, text: parsed.text });
      }
      const routing_path = isRoutingPath((parsed as { routing_path?: unknown }).routing_path)
        ? ((parsed as { routing_path?: RoutingPath }).routing_path)
        : undefined;
      const severity = parseSeverity(parsed.severity) ?? undefined;
      return normalizeIntent(raw, { action, text: parsed.text, status: parsed.status, severity, routing_path });
    } catch {
      return ruleClassify(raw); // network/parse failure → deterministic fallback
    }
  }
}

/** Deterministic fake for tests / no-OpenAI dev — pure rule classifier. */
export class FakeIntentClassifier implements IntentClassifier {
  calls: string[] = [];
  async classify(raw: string): Promise<Intent> {
    this.calls.push(raw);
    return ruleClassify(raw);
  }
}

// --- Injection seam (mirrors the Summarizer seam in incident.ts). ---
export function __setIntentClassifier(f: ((env: Env) => IntentClassifier) | undefined): void {
  setClientOverride("intentClassifier", f);
}
export function buildIntentClassifier(env: Env): IntentClassifier {
  return buildClient<IntentClassifier>("intentClassifier", env, {
    fake: () => new FakeIntentClassifier(),
    // No API key: the rule-based fake, as before.
    real: () =>
      env.OPENAI_API_KEY
        ? new OpenAiIntentClassifier(env.OPENAI_API_KEY, fastModel(env), () => recordAiCall(env))
        : new FakeIntentClassifier(),
  });
}

/** What applyIntent did, so the router can report / the bot can confirm. */
export type IntentOutcome =
  | { applied: "update" | "status" | "severity" | "escalate" | "summarize" | "resolve" | "route" }
  /** Severity was already that level: nothing changed, so nothing is audited (#656). */
  | { applied: "severity"; unchanged: true }
  | { applied: "unknown" }
  /** Refused: the incident is resolved, and the asker was told so (ephemeral). */
  | { applied: "refused_resolved" }
  /** Refused: an escalation to yourself or an app; the asker was told why (#335). */
  | { applied: "refused_escalate" }
  /** A Support-led route asked for at SEV1/SEV2 (#366). */
  | { applied: "refused_route" }
  /** A Monitoring check-back time we couldn't read; the asker was told (#454). */
  | { applied: "refused_soak" };

/**
 * Dispatch a classified intent through the SHARED command functions — the same
 * path slash commands, buttons, and the web UI use. Channel-scoped: the caller
 * has already resolved this to a mapped incident. Best-effort; a wrong action is
 * as cheap to correct as any Slack message.
 */
export async function applyIntent(
  env: Env,
  incidentId: string,
  channelId: string,
  userId: string,
  intent: Intent,
  /** The message as typed, for phrases a classifier may not carry through (#280). */
  raw?: string,
): Promise<IntentOutcome> {
  // Lazy imports avoid a module cycle (commands.ts → … → intent.ts).
  const { postIncidentUpdate } = await import("./commands");
  const refuse = async (): Promise<IntentOutcome> => {
    // Visible in the channel (#157): an ephemeral was easy to miss, and the
    // rest of the channel should also learn the incident is closed.
    const { resolvedReply } = await import("./openGuard");
    const { buildRouterSlack } = await import("../slack/eventRouter");
    await buildRouterSlack(env).postMessage(channelId, resolvedReply(incidentId, userId)).catch(() => {});
    return { applied: "refused_resolved" };
  };

  switch (intent.action) {
    case "update": {
      // Zero-width characters alone are no text (#483).
      // Mentions show as plain text and labelled links as their address, as on
      // every other door (#634, #726). Only the author prefix is a live mention.
      const typedBody = defuseUpdateMarkup(visibleText(intent.text));
      const body = typedBody || `Update requested by <@${userId}>.`;
      if (!(await postIncidentUpdate(env, incidentId, `<@${userId}>: ${body}`))) return refuse();
      return { applied: "update" };
    }
    case "status": {
      if (!intent.status) return { applied: "unknown" };
      // "monitoring until 24h: fix deployed" starts a soak with a check-back time (#280).
      const { parseSoakMention, parseSoakNote, isUnreadableSoak, isUnreadableSoakMention, SOAK_UNREADABLE_TEXT } = await import("./soak");
      const typed = visibleText(intent.text);
      const inNote = intent.status === "monitoring" ? parseSoakNote(typed) : undefined;
      const soak = inNote ?? (intent.status === "monitoring" && raw ? parseSoakMention(stripMention(raw)) : undefined);
      // A check-back time we can't read ("for 3 months") is refused, not
      // silently dropped: the asker would think reminders were paused (#454).
      if (
        intent.status === "monitoring" &&
        !soak &&
        ((/^(?:until|for)\s+\d/i.test(typed) && isUnreadableSoak(typed)) || (raw && isUnreadableSoakMention(stripMention(raw))))
      ) {
        const { buildRouterSlack } = await import("../slack/eventRouter");
        await buildRouterSlack(env).postEphemeral(channelId, userId, SOAK_UNREADABLE_TEXT).catch(() => {});
        return { applied: "refused_soak" };
      }
      // The note never repeats the check-back phrase: what follows it, as typed.
      const rest = soak ? soak.rest : typed;
      const note = rest || `Status set to *${intent.status}* by <@${userId}>.`;
      if (!(await postIncidentUpdate(env, incidentId, note, intent.status, { by: `<@${userId}>`, soakMs: soak?.durationMs }))) return refuse();
      return { applied: "status" };
    }
    case "severity": {
      if (!intent.severity) return { applied: "unknown" };
      const { setSeverity } = await import("./severity");
      const result = await setSeverity(env, incidentId, intent.severity, userId);
      if (result === "resolved") return refuse();
      if (result === "unchanged") return { applied: "severity", unchanged: true };
      return { applied: "severity" };
    }
    case "escalate": {
      // Nobody is pulled into a closed incident (#540). Checked before the
      // target, so the asker isn't sent off to pick a person first.
      const { isIncidentResolved } = await import("./openGuard");
      if (await isIncidentResolved(env, incidentId)) return refuse();
      if (!intent.targets?.length) return { applied: "unknown" };
      const { buildRouterSlack } = await import("../slack/eventRouter");
      const slack = buildRouterSlack(env);
      const reason = intent.text ? `: “${intent.text}”` : ".";
      const { escalateToUser, checkEscalateTargets } = await import("./escalate");
      // Yourself or the incident app: say why, privately, instead of paging (#335).
      const { page, refused } = await checkEscalateTargets(slack, userId, intent.targets);
      // Someone named only in the message is not paged; say so, in case they were meant to be (#541).
      const named = (intent.others ?? []).filter((id) => id !== userId);
      const bots = await Promise.all(named.map((id) => (slack.isBot ? slack.isBot(id).catch(() => false) : false)));
      const others = named.filter((_, i) => !bots[i]);
      const notes = [...refused];
      if (page.length && others.length) {
        notes.push(`Not paged: ${others.map((id) => `<@${id}>`).join(", ")}, mentioned in your message. To page them too, say \`escalate to @name\`.`);
      }
      if (notes.length) await slack.postEphemeral(channelId, userId, notes.join("\n")).catch(() => {});
      if (page.length === 0) return { applied: "refused_escalate" };
      for (const target of page) {
        await escalateToUser(env, slack, { incidentId, channelId, from: userId, target, reason, via: "mention" });
      }
      return { applied: "escalate" };
    }
    case "summarize": {
      // A summary never writes to a resolved incident (#156); the router answers
      // those as a read instead, so this is only a backstop.
      const { isIncidentResolved } = await import("./openGuard");
      if (await isIncidentResolved(env, incidentId)) return refuse();
      const { summarizeIncidentNow } = await import("./commands");
      await summarizeIncidentNow(env, incidentId);
      return { applied: "summarize" };
    }
    case "route": {
      if (!intent.routing_path) return { applied: "unknown" };
      const { setRoutingPath } = await import("./routing");
      const outcome = await setRoutingPath(env, incidentId, intent.routing_path, userId);
      if (outcome === "resolved") return refuse();
      if (outcome === "full_required") {
        const { lowerToSupportLedText } = await import("../status/severityScheme");
        const { buildRouterSlack } = await import("../slack/eventRouter");
        await buildRouterSlack(env).postEphemeral(channelId, userId, lowerToSupportLedText()).catch(() => {});
        return { applied: "refused_route" };
      }
      return { applied: "route" };
    }
    case "resolve": {
      const { requestResolve, tellCardNotPosted } = await import("./jointResolve");
      const req = await requestResolve(env, incidentId, channelId, userId, intent.text || undefined);
      if (!req) return refuse();
      if (!req.card_posted) await tellCardNotPosted(env, channelId, userId);
      return { applied: "resolve" };
    }
    default:
      return { applied: "unknown" };
  }
}
