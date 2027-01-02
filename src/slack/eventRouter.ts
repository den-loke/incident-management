/// <reference types="@cloudflare/workers-types" />
import { sevCode } from "../status/severityScheme";
import type { IncidentSeverity } from "../status/types";
import { DRILLS_ONLY_REFUSAL, DrillsOnlyError } from "../incidents/drillsOnly";
import type { Env } from "../env";
import { auditSlack } from "../audit/log";
import { D1Db } from "../status/d1";
import {
  commandRequest,
  declareIncident,
} from "../incidents/commands";
import { INCIDENT_NAME_MAX, isBareDrillTag, titleTooLongText } from "../incidents/drills";
import { visibleText } from "../incidents/visibleText";
import { cancelResolveRequest } from "../incidents/jointResolve";
import { publishHomeView } from "../stakeholders/service";
import {
  buildIntentClassifier,
  type Intent,
  applyIntent,
  explicitUpdateBody,
  isCancelResolveCommand,
  isEmptyUpdateInstruction,
  isQuestion,
  isSummaryRequest,
  asksAboutTheOtherIncident,
  isOtherIncidentsQuestion,
  invalidSeverityLevel,
  invalidSeverityReply,
  relativeSeverityStep,
  stepSeverity,
  stripMention,
} from "../incidents/intent";
import { asksForSeveralIncidents, asksForTheOtherIncident, leftOutNotice, noneDoneNotice, statusNote } from "../incidents/otherCommands";
import { answerMention } from "../incidents/answerer";
import type { SlackClient } from "../clients/slack";
import { escapeMrkdwn, unescapeSlackAmp, unescapeSlackText } from "./escape";
import { setClientOverride, slackClientFor } from "../clients/deps";

// Slack client builder for router-initiated posts (conversational escalate +
// intent acks). Mirrors the seam in the other services.
export function __setRouterSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("router", f);
}
export function buildRouterSlack(env: Env): SlackClient {
  return slackClientFor("router", env);
}

/**
 * Routes verified Slack events to the right Incident Durable Object.
 *
 *  - A DECLARE trigger mints a NEW incident: a fresh DO named by a generated
 *    id, which creates its own Slack channel and arms its alarm. The
 *    channel->DO mapping is then recorded in D1 so later events in that channel
 *    find the same DO. Only an explicit "@bot declare …" acts at once; a plain
 *    message starting with `declare` gets an ephemeral confirm button first,
 *    so chat like "declare victory" can't open an incident by accident (#200).
 *  - A plain message starting with `resolve` IN a mapped incident channel gets
 *    an ephemeral confirm button; the click REQUESTS resolution (joint
 *    sign-off). An @-mention ("@bot resolve …") goes through the intent path.
 *  - Any other message event is routed to the DO that owns its channel (looked
 *    up in `incident_channels`); unmapped channels are ignored, except that an
 *    @-mention there gets a short "not an incident channel" reply (#148).
 *
 * Kept separate from index.ts so the classify + dispatch logic is unit-testable
 * and the HTTP handler stays thin. See docs/ARCHITECTURE.md §2 & §4.
 */

interface SlackEventEnvelope {
  type?: string;
  /** Our own Slack app id (present on every Events API delivery). */
  api_app_id?: string;
  /** The installation(s) this event was delivered for; user_id is our bot user. */
  authorizations?: { user_id?: string; is_bot?: boolean }[];
  event?: SlackEvent;
}
interface SlackEvent {
  type?: string;
  subtype?: string;
  channel?: string;
  user?: string;
  text?: string;
  ts?: string;
  /** Set when the message was posted inside a thread: the thread's parent ts. */
  thread_ts?: string;
  bot_id?: string;
  app_id?: string;
  bot_profile?: { app_id?: string; user_id?: string };
  tab?: string;
}

/**
 * True when an event must be ignored as a bot echo. We ignore OUR OWN app's
 * posts (loop protection) and pure bot posts that carry no human `user`.
 *
 * We deliberately do NOT ignore every event with a `bot_id`: Slack stamps a
 * `bot_id` on messages a human posts through another app with their user
 * token (e.g. the E2E persona app, or any integration acting as a user). Those
 * are real people talking in the incident and must be captured and acted on.
 */
export function isBotEcho(envelope: SlackEventEnvelope, event: SlackEvent): boolean {
  if (!event.bot_id) return false;
  if (!event.user) return true; // a bot posting as itself, no human behind it
  const ourApp = envelope.api_app_id;
  if (ourApp && (event.app_id === ourApp || event.bot_profile?.app_id === ourApp)) {
    return true;
  }
  const ourBotUsers = (envelope.authorizations ?? [])
    .filter((a) => a.is_bot !== false)
    .map((a) => a.user_id)
    .filter(Boolean);
  if (event.user && ourBotUsers.includes(event.user)) return true;
  if (event.bot_profile?.user_id && ourBotUsers.includes(event.bot_profile.user_id)) return true;
  return false;
}

/**
 * True for subtypes the router skips: edits, deletes, joins and other system
 * messages. A thread reply with "Also send to channel" ticked carries
 * `thread_broadcast`, but it is a person talking, so it is handled like any
 * other reply (#542).
 */
function isIgnoredSubtype(subtype: string | undefined): boolean {
  return Boolean(subtype) && subtype !== "thread_broadcast";
}

const DECLARE_RE = /^(?:\/incident\s+)?declare\b[\s:,.\-–—]*/i;

export interface RouteResult {
  action:
    | "declared"
    | "routed"
    | "resolved"
    | "resolve-requested"
    | "confirm-prompted"
    | "mention-actioned"
    | "answered"
    | "home-published"
    | "ignored";
  incidentId?: string;
  channelId?: string;
  intent?: string;
  /** A declare that folded into an incident with the same title instead of opening one (#147). */
  duplicate?: boolean;
}

/**
 * Parse a declare trigger's text into an incident name ("" when no title was
 * given, #235). Slack's `&amp;`, `&lt;` and `&gt;` are decoded, so "Fish & chips"
 * is stored as typed, not as "Fish &amp; chips" (#359).
 */
function parseDeclare(text: string): string {
  return visibleText(unescapeSlackText(text.replace(DECLARE_RE, "")));
}

/** Reply for "@bot declare" with no title: a title is the minimum anyone needs to decide to join. */
export const DECLARE_NEEDS_TITLE =
  "What's wrong? Add a short title, for example `@bot declare checkout is returning errors`. Nothing was declared.";

/** Drop a leading `<@BOT>` so "@bot declare …" parses like "declare …". */
function stripMentionPrefix(text: string): string {
  return text.replace(/^\s*<@[A-Z0-9_]+(?:\|[^>]*)?>[\s:,]*/i, "");
}

const INCIDENT_WORD = /\bincidents?\b/i;

/**
 * Chat inside an incident channel that talks about declaring an incident
 * ("declare" AND "incident" anywhere). Only used to say "you're already in
 * INC-n" (#200); outside incident channels plain chat is never acted on.
 */
export function isChatDeclare(text: string): boolean {
  return /\bdeclare\b/i.test(text) && INCIDENT_WORD.test(text);
}

/** Chat that asks to resolve: "resolve(d)" AND "incident" anywhere (#200). */
export function isChatResolve(text: string): boolean {
  return /\bresolve[ds]?\b/i.test(text) && INCIDENT_WORD.test(text);
}

/** A resolve note from resolve chat: whatever follows "…resolve … incident", if anything. */
export function parseChatResolve(text: string): string | undefined {
  const m = text.match(/\bresolve[ds]?\b.*?\bincidents?\b[\s:,.\-–—]*(.*)$/is);
  const note = (m?.[1] ?? "").trim();
  return note || undefined;
}

/**
 * Ephemeral reply to a declare made inside an incident channel (#200). When the
 * channel's incident is resolved, say so: "you're already in INC-n's channel"
 * reads as if it were still live, right after the resolved notice told people
 * to declare a new one (#445).
 */
export function alreadyInIncidentText(incidentId: string, resolved = false): string {
  if (resolved) {
    return `${incidentId} is resolved, and its channel stays tied to it, so I didn't open a new incident here. Declare the follow-up from a channel that isn't an incident channel and mention ${incidentId} in it.`;
  }
  return `You're already in ${incidentId}'s channel, so I didn't open another incident. To declare a separate one, do it from a non-incident channel.`;
}

/** The same reply, worded for whether the channel's incident is resolved (#445). */
export async function alreadyInIncidentReply(env: Env, incidentId: string): Promise<string> {
  const { isIncidentResolved } = await import("../incidents/openGuard");
  const resolved = await isIncidentResolved(env, incidentId).catch(() => false);
  return alreadyInIncidentText(incidentId, resolved);
}

/** The reaction that shows an @mention was picked up while the bot works on it (#456). */
export const WORKING_REACTION = "eyes";

/**
 * Route one Slack event. An @mention the bot will handle gets an :eyes:
 * reaction first, so the asker sees it was picked up while the classifier or
 * answerer runs, and the reaction comes off once handling ends, whatever the
 * outcome (#456). Both calls are best effort: a failure never blocks the reply.
 * This runs inside the handed-off work (`waitUntil`), after Slack's 3s ack.
 */
export async function routeSlackEvent(
  envelope: SlackEventEnvelope,
  env: Env,
): Promise<RouteResult> {
  const target = workingReactionTarget(envelope);
  if (!target) return routeEvent(envelope, env);
  let slack: SlackClient | undefined;
  try {
    slack = buildRouterSlack(env);
    await slack.addReaction(target.channel, target.ts, WORKING_REACTION);
  } catch {
    // Best effort: a missing scope or a deleted message doesn't stop the reply.
  }
  try {
    return await routeEvent(envelope, env);
  } finally {
    try {
      await slack?.removeReaction?.(target.channel, target.ts, WORKING_REACTION);
    } catch {
      // Best effort, as above.
    }
  }
}

/** The message to react to: a human's @mention the router will handle, or nothing. */
function workingReactionTarget(envelope: SlackEventEnvelope): { channel: string; ts: string } | undefined {
  const event = envelope.type === "event_callback" ? envelope.event : undefined;
  if (!event || event.type !== "app_mention" || isIgnoredSubtype(event.subtype)) return undefined;
  if (!event.channel || !event.ts || isBotEcho(envelope, event)) return undefined;
  return { channel: event.channel, ts: event.ts };
}

async function routeEvent(
  envelope: SlackEventEnvelope,
  env: Env,
): Promise<RouteResult> {
  if (envelope.type !== "event_callback" || !envelope.event) {
    return { action: "ignored" };
  }
  // Message text arrives with `&` as `&amp;`; decode it once here so bodies
  // (updates, resolve notes) are stored as typed (#361). `<`/`>` stay escaped.
  const event = typeof envelope.event.text === "string"
    ? { ...envelope.event, text: unescapeSlackAmp(envelope.event.text) }
    : envelope.event;
  // App Home tab opened → (re)publish the Home view for that user.
  if (event.type === "app_home_opened" && event.user) {
    // Slack sends app_home_opened for the Home, Messages, and About tabs; only
    // publish for the Home tab (tab omitted on some payloads → treat as home).
    if (!event.tab || event.tab === "home") {
      await publishHomeView(env, event.user);
    }
    return { action: "home-published" };
  }
  // Someone joined a channel: if it's an incident's, catch them up privately (#266).
  if (event.type === "member_joined_channel" && event.user && event.channel) {
    const ourBots = (envelope.authorizations ?? []).map((a) => a.user_id);
    if (ourBots.includes(event.user)) return { action: "ignored" };
    const joined = await new D1Db(env.DB).get<{ incident_id: string }>(
      "SELECT incident_id FROM incident_channels WHERE channel = ?",
      [event.channel],
    );
    if (!joined) return { action: "ignored" };
    // An escalated person arriving is acknowledged in the channel AND still gets
    // the private catch-up: they need it most.
    const { acknowledgeEscalation } = await import("../incidents/escalate");
    const acked = await acknowledgeEscalation(env, buildRouterSlack(env), joined.incident_id, event.channel, event.user).catch(() => false);
    const { sendCatchUp } = await import("../incidents/catchUp");
    const sent = await sendCatchUp(env, joined.incident_id, event.channel, event.user);
    return {
      action: acked || sent ? "answered" : "ignored",
      incidentId: joined.incident_id,
      channelId: event.channel,
      intent: acked ? "escalation-ack" : "catch-up",
    };
  }
  if (event.type !== "message" && event.type !== "app_mention") {
    return { action: "ignored" };
  }
  if (isIgnoredSubtype(event.subtype) || isBotEcho(envelope, event)) {
    // Skip our own bot echoes and edited/joined/left system subtypes.
    return { action: "ignored" };
  }

  const db = new D1Db(env.DB);

  if (!event.channel) return { action: "ignored" };
  const row = await db.get<{ do_id: string; incident_id: string }>(
    "SELECT do_id, incident_id FROM incident_channels WHERE channel = ?",
    [event.channel],
  );

  // A person who was escalated into this incident and now speaks has answered.
  if (row && event.user && event.type === "message") {
    const { acknowledgeEscalation } = await import("../incidents/escalate");
    await acknowledgeEscalation(env, buildRouterSlack(env), row.incident_id, event.channel, event.user).catch(() => false);
  }

  // Declaring from inside an incident channel makes no sense: you're already
  // in one (#200). Say which, and where a separate incident is declared from.
  const mentionText = event.type === "app_mention" ? stripMentionPrefix(event.text ?? "") : "";
  const explicitDeclare = event.type === "app_mention" && DECLARE_RE.test(mentionText);
  const chatDeclare = event.type === "message" && isChatDeclare(event.text ?? "");
  if (row && (explicitDeclare || chatDeclare)) {
    if (event.user) {
      await buildRouterSlack(env)
        .postEphemeral(event.channel, event.user, await alreadyInIncidentReply(env, row.incident_id))
        .catch(() => {});
    }
    return { action: "ignored", incidentId: row.incident_id, channelId: event.channel };
  }

  // "@bot declare …" is explicit: declare at once.
  if (explicitDeclare) {
    const name = parseDeclare(mentionText);
    // A bare drill tag ("[E2E]") is not a title either (#347).
    if (!name || isBareDrillTag(name)) {
      const slack = buildRouterSlack(env);
      await (event.user
        ? slack.postEphemeral(event.channel, event.user, DECLARE_NEEDS_TITLE)
        : slack.postMessage(event.channel, DECLARE_NEEDS_TITLE)
      ).catch(() => {});
      return { action: "ignored" };
    }
    // Same 200-character limit as the web, MCP and practice doors (#348).
    if (name.length > INCIDENT_NAME_MAX) {
      const slack = buildRouterSlack(env);
      const reply = titleTooLongText(name.length);
      await (event.user ? slack.postEphemeral(event.channel, event.user, reply) : slack.postMessage(event.channel, reply)).catch(() => {});
      return { action: "ignored" };
    }
    let declared: Awaited<ReturnType<typeof declareIncident>>;
    try {
      declared = await declareIncident(env, name, undefined, undefined, undefined, {
        declaredBy: event.user,
        sourceChannel: event.channel,
        dedupe: true,
      });
    } catch (e) {
      // Drills-only mode (#547): a real declare is refused, with the way to start a drill.
      if (!(e instanceof DrillsOnlyError)) throw e;
      const slack = buildRouterSlack(env);
      await (event.user
        ? slack.postEphemeral(event.channel, event.user, DRILLS_ONLY_REFUSAL)
        : slack.postMessage(event.channel, DRILLS_ONLY_REFUSAL)
      ).catch(() => {});
      return { action: "ignored" };
    }
    const { incidentId, duplicate } = declared;
    const channelId = declared.channelId ?? undefined;
    // A repeat of a just-declared title opened nothing (#147); the pointer it
    // posted names the existing incident.
    if (duplicate) return { action: "declared", incidentId, channelId, duplicate: true };
    await auditSlack(env, event.user, "incident.declare", { type: "incident", id: incidentId }, { via: "message" });
    return { action: "declared", incidentId, channelId };
  }

  // Ongoing message: route to the DO that owns this channel, if any.
  if (!row) {
    // A mention in a channel that isn't an incident channel (e.g. the shared
    // declare channel): say so instead of staying silent, which reads as
    // success under pressure (#148). Plain messages there stay ignored.
    if (event.type === "app_mention") return replyOutsideIncident(env, db, event);
    return { action: "ignored" };
  }

  const stub = env.INCIDENT.get(env.INCIDENT.idFromName(row.do_id));

  // Conversational control: an @-mention of the bot in a mapped incident channel
  // is interpreted as a natural-language instruction (update / status / severity
  // / escalate / summarize / resolve) and dispatched through the SHARED command
  // functions — a third surface alongside slash commands + the button panel.
  // (A resolve intent still flows through the joint-resolve requestResolve path.)
  if (event.type === "app_mention") {
    // "set severity to sev7": there is no such level, so say what the levels
    // are instead of handing it to the classifier or the question answerer (#149).
    // An explicit "update: <text>" is posted as typed: its words are the
    // responder's own record, so a "severity 5" or "INC-644?" inside it must not
    // stop it being saved (#682). The three read-the-whole-message checks below
    // only run for everything else.
    const typedUpdate = explicitUpdateBody(event.text ?? "") !== undefined;
    const badLevel = typedUpdate ? undefined : invalidSeverityLevel(event.text ?? "");
    if (badLevel) {
      const leftOut = leftOutNotice(stripMention(event.text ?? ""), "severity");
      await buildRouterSlack(env)
        .postMessage(event.channel, `<@${event.user ?? "there"}> ${invalidSeverityReply(badLevel)}${leftOut ? ` ${leftOut}` : ""}`)
        .catch(() => {});
      return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "invalid-severity" };
    }
    // A question naming a DIFFERENT, known incident ("what's the latest on
    // INC-97?" asked in INC-96's channel) is answered from that incident's
    // record, with a pointer to its channel, as off-channel questions are
    // (#207). Only questions: a command naming another incident changes
    // nothing anywhere and is pointed at that incident's channel (#323).
    const otherAnswer = typedUpdate ? undefined : await answerAboutOtherIncident(env, db, event, row.incident_id);
    if (otherAnswer) return otherAnswer;
    // "What other incidents are open?" has no answer in this incident's own
    // record, so it gets the list of the other open incidents, in the thread
    // like any answer (#299). Answer only: nothing is changed from here.
    if (!typedUpdate && isOtherIncidentsQuestion(event.text ?? "")) {
      const list = await openIncidentsAnswer(env, db, { otherThan: row.incident_id });
      await buildRouterSlack(env)
        .postMessage(event.channel, `<@${event.user ?? "there"}> ${list}`, answerThreadTs(event))
        .catch(() => {});
      return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "other-open-incidents" };
    }
    // A command naming another incident (by id, or "the other incident") is
    // refused before any reply that is about THIS incident: cancelling a resolve
    // or "already the lowest" would otherwise act on / read as this channel's (#784).
    if (!typedUpdate) {
      const stepOrCancel =
        isCancelResolveCommand(event.text ?? "") ||
        relativeSeverityStep(event.text ?? "") !== null ||
        isSummaryRequest(event.text ?? "") ||
        asksAboutTheOtherIncident(event.text ?? "");
      if (stepOrCancel) {
        const other = await otherIncidentNamed(db, event.text ?? "", row.incident_id);
        const reply = other
          ? wrongChannelText(row.incident_id, other)
          : asksForTheOtherIncident(stripMention(event.text ?? "")) || asksAboutTheOtherIncident(event.text ?? "")
            ? await otherIncidentRefusal(db, row.incident_id)
            : undefined;
        if (reply) {
          await buildRouterSlack(env).postMessage(event.channel, `<@${event.user ?? "there"}> ${reply}`, answerThreadTs(event)).catch(() => {});
          return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "other-incident-command" };
        }
      }
    }
    // "cancel the resolve" / "don't resolve": drops a pending resolve request,
    // as the Cancel button does. Otherwise it would be offered back as an update
    // while the request stays pending (#722).
    if (!typedUpdate && isCancelResolveCommand(event.text ?? "")) {
      const cancelled = await cancelResolveRequest(env, row.incident_id, { by: event.user ?? "someone" });
      await buildRouterSlack(env)
        .postMessage(
          event.channel,
          `<@${event.user ?? "there"}> ${cancelled ? "Resolve request cancelled." : "There is no resolve request waiting, so nothing was cancelled."}`,
          answerThreadTs(event),
        )
        .catch(() => {});
      return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "cancel-resolve" };
    }
    if (isEmptyUpdateInstruction(event.text ?? "")) {
      await buildRouterSlack(env)
        .postMessage(
          event.channel,
          `<@${event.user ?? "there"}> Add the text after \`update:\`, for example \`update: pool raised, monitoring\`. Nothing was posted.`,
          answerThreadTs(event),
        )
        .catch(() => {});
      return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "update-empty" };
    }
    // "update: <body>" is an update, posted as typed. The model is not asked:
    // it could read the words ("support only for now") as a response change and
    // drop the update, and it must never trim or reword it (#208, #697).
    const typedBody = explicitUpdateBody(event.text ?? "");
    // "bump it up one level" / "lower the severity": relative to the current
    // severity, which the model isn't told, so it is worked out here (#723).
    const step = typedBody ? null : relativeSeverityStep(event.text ?? "");
    let stepped: Intent | null = null;
    if (step) {
      const cur = (await db.all<{ severity: string | null }>(`SELECT severity FROM incidents WHERE id = ?`, [row.incident_id]))[0]?.severity;
      const { isIncidentResolved } = await import("../incidents/openGuard");
      if (cur && !(await isIncidentResolved(env, row.incident_id))) {
        const next = stepSeverity(cur as IncidentSeverity, step);
        if (!next) {
          const end = step > 0 ? "already the highest" : "already the lowest";
          const others = await othersLeftAloneNotice(db, event.text ?? "", row.incident_id);
          await postRecordedAnswer(env, row.incident_id, event, `<@${event.user ?? "there"}> The severity is ${end} it can go (${sevCode(cur)}). Nothing changed.${others ? ` ${others}` : ""}`);
          return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "severity-at-limit" };
        }
        stepped = { action: "severity", severity: next };
      }
    }
    let intent: Intent = typedBody
      ? { action: "update", text: typedBody }
      : stepped ?? (await buildIntentClassifier(env).classify(event.text ?? ""));
    // "set status to identified and update: found it": the status change posts
    // its note as the update, so both are done, with the text as typed (#543).
    if (intent.action === "status") {
      intent = { ...intent, text: statusNote(stripMention(event.text ?? ""), intent.text) };
    }
    // A question labelled `summarize` ("what's the status and who's leading?")
    // is still a question: answer the asker rather than post an unaddressed
    // channel summary (#171). Mutating intents keep their command meaning.
    // A summary of a RESOLVED incident is a read too: answer the asker from the
    // record instead of appending a "summary" update, which would restamp the
    // resolve time and skew MTTR (#156).
    const readOnlySummary =
      intent.action === "summarize" &&
      (isQuestion(event.text ?? "") ||
        (await (await import("../incidents/openGuard")).isIncidentResolved(env, row.incident_id)));
    // Two commands the classifier couldn't choose between: none was done, so say
    // that, rather than offer the commands back as an update to post (#631).
    if (intent.action === "unknown" && !isQuestion(event.text ?? "")) {
      const none = noneDoneNotice(stripMention(event.text ?? ""));
      const { isIncidentResolved } = await import("../incidents/openGuard");
      if (none && !(await isIncidentResolved(env, row.incident_id))) {
        await postRecordedAnswer(env, row.incident_id, event, `<@${event.user ?? "there"}> ${none}`);
        return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "several-commands" };
      }
    }
    // A statement, not a question ("no change", "everyone is good to go", #614):
    // offer it as an update with a button. Nothing is posted until it's pressed,
    // and it's only ever an update, never a status change or a resolve.
    if (intent.action === "unknown" && !readOnlySummary) {
      const { looksLikeUpdate, offerUpdate } = await import("../incidents/updateSuggestion");
      const { isIncidentResolved } = await import("../incidents/openGuard");
      if (looksLikeUpdate(event.text ?? "") && !(await isIncidentResolved(env, row.incident_id))) {
        const ts = await offerUpdate(env, buildRouterSlack(env), {
          incidentId: row.incident_id,
          channel: event.channel,
          threadTs: answerThreadTs(event) ?? event.ts ?? "",
          from: event.user ?? "there",
          raw: event.text ?? "",
        }).catch(() => null);
        if (ts) return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "update-offered" };
      }
    }
    if (intent.action === "unknown" || readOnlySummary) {
      // Not a mutating command — treat it as a QUESTION and answer it in natural
      // language, grounded in the incident's real state (status, severity, roles,
      // timeline, durations, on-call). This is the agentic path: the bot is an
      // assistant in-channel, not a command parser with a canned help string.
      const question = stripMention(event.text ?? "") || "what's the status?";
      const reply = await answerMention(env, row.incident_id, question, { channelId: event.channel, questionTs: event.ts, questionText: event.text, threadTs: event.thread_ts });
      // Answers go in a thread under the question, so Q&A doesn't clutter the
      // incident's channel timeline. Commands stay channel-visible.
      await postRecordedAnswer(env, row.incident_id, event, `<@${event.user ?? "there"}> ${reply}`);
      return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "answer" };
    }
    // A command that names a DIFFERENT, known incident was most likely typed in
    // the wrong channel. Carrying it out here would silently record a wrong
    // update, change severity or start a resolve on the wrong incident, so
    // nothing changes and the reply points at the right channel (#323).
    // An explicit "update: <body>" may mention another incident in its body
    // ("update: same root cause as INC-150"): only the part before the body counts.
    const verbatimBody = intent.action === "update" ? explicitUpdateBody(event.text ?? "") : undefined;
    const commandPart = verbatimBody ? (event.text ?? "").slice(0, (event.text ?? "").lastIndexOf(verbatimBody)) : event.text ?? "";
    const elsewhere = await otherIncidentNamed(db, commandPart, row.incident_id);
    if (elsewhere) {
      await buildRouterSlack(env)
        .postMessage(
          event.channel,
          `<@${event.user ?? "there"}> ${wrongChannelText(row.incident_id, elsewhere)}`,
          answerThreadTs(event),
        )
        .catch(() => {});
      return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "other-incident-command" };
    }
    // "the other incident" names no id, so it cannot be told apart from this one:
    // change nothing and say where the other open incidents are (#768).
    if (asksForTheOtherIncident(stripMention(commandPart))) {
      const reply = await otherIncidentRefusal(db, row.incident_id);
      await buildRouterSlack(env).postMessage(event.channel, `<@${event.user ?? "there"}> ${reply}`, answerThreadTs(event)).catch(() => {});
      return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: "other-incident-command" };
    }
    const outcome = await applyIntent(env, row.incident_id, event.channel, event.user ?? "unknown", intent, event.text ?? "");
    // Other commands in the same message are not carried out; say which (#543).
    const leftOut = leftOutNotice(stripMention(event.text ?? ""), intent.action, outcome.applied === "status" ? intent.text : "");
    if (outcome.applied === "unknown") {
      // A command missing what it needs (escalate with no person, a status with
      // no value) changed nothing. Say so, rather than stay silent (#453).
      const { missingFieldReply } = await import("../incidents/intent");
      const missing = missingFieldReply(intent.action);
      const reply = (missing && leftOut ? `${missing} ${leftOut}` : missing) ?? (await answerMention(env, row.incident_id, stripMention(event.text ?? "") || "what's the status?", { channelId: event.channel, questionTs: event.ts, questionText: event.text, threadTs: event.thread_ts }));
      await postRecordedAnswer(env, row.incident_id, event, `<@${event.user ?? "there"}> ${reply}`);
      return { action: "answered", incidentId: row.incident_id, channelId: event.channel, intent: `${intent.action}-missing` };
    }
    // On a resolved incident everything was refused, and the reply said so.
    // "set both incidents to sev2" changed this one only; say so (#751). Not
    // when it was refused (nothing was done), nor for an update: its text is a
    // record of what happened, not a request.
    const others =
      outcome.applied === "update" || outcome.applied.startsWith("refused")
        ? undefined
        : await othersLeftAloneNotice(db, event.text ?? "", row.incident_id);
    const notices = [others, outcome.applied === "refused_resolved" ? undefined : leftOut].filter(Boolean);
    if (notices.length) {
      await postRecordedAnswer(env, row.incident_id, event, `<@${event.user ?? "there"}> ${notices.join(" ")}`);
    }
    const MENTION_ACTION: Record<string, string> = {
      update: "incident.update.post",
      status: "incident.update.post",
      severity: "incident.severity.set",
      escalate: "incident.escalate",
      summarize: "incident.summarize",
      resolve: "incident.resolve.request",
      route: "incident.route.set",
    };
    const audited = "unchanged" in outcome && outcome.unchanged ? undefined : MENTION_ACTION[outcome.applied];
    if (audited) {
      await auditSlack(env, event.user, audited, { type: "incident", id: row.incident_id }, {
        via: "mention",
        intent: outcome.applied,
      });
    }
    return {
      action: "mention-actioned",
      incidentId: row.incident_id,
      channelId: event.channel,
      intent: outcome.applied,
    };
  }

  // A resolve trigger in the incident's own channel REQUESTS resolution: it
  // posts a Confirm button; a different person confirms to actually resolve
  // (joint sign-off). See jointResolve.ts.
  // Chat that mentions resolving the incident only asks (#200); the click
  // requests resolve, and a different person still confirms (joint sign-off).
  if (event.type === "message" && isChatResolve(event.text ?? "")) {
    const { isIncidentResolved, resolvedReply } = await import("../incidents/openGuard");
    if (await isIncidentResolved(env, row.incident_id)) {
      // A visible reply, not an ephemeral: responders who keep typing into a
      // closed incident's channel need to see it's closed (#157).
      await buildRouterSlack(env)
        .postMessage(event.channel, resolvedReply(row.incident_id, event.user))
        .catch(() => {});
      return { action: "ignored", incidentId: row.incident_id, channelId: event.channel };
    }
    // Chat about resolving ANOTHER incident ("can we resolve the INC-150
    // incident?") must not offer to resolve this one (#323).
    const elsewhere = await otherIncidentNamed(db, event.text ?? "", row.incident_id);
    if (elsewhere) {
      if (event.user) {
        await buildRouterSlack(env)
          .postEphemeral(event.channel, event.user, wrongChannelText(row.incident_id, elsewhere))
          .catch(() => {});
      }
      return { action: "ignored", incidentId: row.incident_id, channelId: event.channel };
    }
    if (event.user) {
      const { resolvePrompt } = await import("./confirmTriggers");
      const p = resolvePrompt(row.incident_id, parseChatResolve(event.text ?? ""));
      await buildRouterSlack(env).postEphemeralBlocks(event.channel, event.user, p.text, p.blocks).catch(() => {});
      return { action: "confirm-prompted", incidentId: row.incident_id, channelId: event.channel };
    }
  }

  await stub.fetch(
    commandRequest({
      cmd: "message",
      user: event.user ?? "unknown",
      text: event.text ?? "",
    }),
  );

  return {
    action: "routed",
    incidentId: row.incident_id,
    channelId: event.channel,
  };
}

/**
 * Where a reply to a question goes: the thread the question was asked in, or a
 * new thread under the question itself. Undefined (top-level) only when the
 * event carries no ts, which real Slack events always do.
 */
export function answerThreadTs(event: Pick<SlackEvent, "ts" | "thread_ts">): string | undefined {
  return event.thread_ts ?? event.ts;
}

/** The first incident id named in the text ("INC-43", "inc 43", "#inc-43"), normalised. */
export function mentionedIncidentId(text: string): string | undefined {
  const m = text.match(/\binc[\s_-]?(\d+)\b/i);
  return m ? `INC-${Number(m[1])}` : undefined;
}

/** Every incident id named in the text, normalised, in order, without repeats. */
export function mentionedIncidentIds(text: string): string[] {
  const ids = [...text.matchAll(/\binc[\s_-]?(\d+)\b/gi)].map((m) => `INC-${Number(m[1])}`);
  return [...new Set(ids)];
}

/**
 * The first known incident, other than this channel's own, that the text names
 * (#323; the slash commands use it too, #394). Undefined when it names none,
 * only its own, or only ids that are not incidents with a channel (a ticket key that happens to look like one must not
 * block a command).
 */
export async function otherIncidentNamed(
  db: D1Db,
  text: string,
  ownIncidentId: string,
): Promise<{ incidentId: string; channel: string } | undefined> {
  // A handful is plenty: a message listing dozens of ids is not a command for one of them.
  for (const id of mentionedIncidentIds(text).slice(0, 10)) {
    if (id === ownIncidentId) continue;
    const target = await db.get<{ channel: string }>(
      "SELECT channel FROM incident_channels WHERE incident_id = ? ORDER BY created_at DESC LIMIT 1",
      [id],
    );
    if (target) return { incidentId: id, channel: target.channel };
  }
  return undefined;
}

/** Reply to a command typed in one incident's channel that names another incident (#323). */
export function wrongChannelText(
  ownIncidentId: string,
  other: { incidentId: string; channel: string },
  updateForm = "`update: <text>`",
): string {
  return (
    `This channel is for ${ownIncidentId}, and that names ${other.incidentId}, so I didn't change anything. ` +
    `For ${other.incidentId}, use <#${other.channel}>. ` +
    `If you meant ${ownIncidentId}, send it again without the other id, or as ${updateForm} to post an update that mentions ${other.incidentId}.`
  );
}

/**
 * What to add when a command asked for "both" or "all" incidents (#751): it only
 * covered this channel's incident, and where the other open ones are. Undefined
 * when it asked for no more than this one, or no other incident is open. Open
 * drills count only from a drill's own channel, as in `openIncidentsAnswer`.
 */
export async function othersLeftAloneNotice(db: D1Db, text: string, ownIncidentId: string): Promise<string | undefined> {
  if (!asksForSeveralIncidents(stripMention(text))) return undefined;
  const list = await otherOpenIncidentsList(db, ownIncidentId);
  if (!list) return undefined;
  return `That only covered ${ownIncidentId}, this channel's incident. Other open incidents were left alone; send it in their own channels too if they need it: ${list}.`;
}

/** The other open incidents with their channels ("INC-2 in #chan, ..."), or undefined when none is open. */
async function otherOpenIncidentsList(db: D1Db, ownIncidentId: string): Promise<string | undefined> {
  const rows = await db.all<{ id: string; channel: string }>(
    `SELECT i.id AS id, MAX(c.channel) AS channel
       FROM incidents i
       JOIN incident_channels c ON c.incident_id = i.id
      WHERE i.status != 'resolved' AND i.id != ?
        AND (COALESCE(i.is_drill, 0) = 0 OR (SELECT is_drill FROM incidents WHERE id = ?) = 1)
      GROUP BY i.id
      ORDER BY i.created_at DESC`,
    [ownIncidentId, ownIncidentId],
  );
  if (rows.length === 0) return undefined;
  const SHOWN = 5;
  const list = rows.slice(0, SHOWN).map((r) => `${r.id} in <#${r.channel}>`).join(", ");
  return rows.length > SHOWN ? `${list}, and ${rows.length - SHOWN} more` : list;
}

/** Reply to a command about "the other incident" (#768): nothing was changed. */
export async function otherIncidentRefusal(db: D1Db, ownIncidentId: string): Promise<string> {
  const list = await otherOpenIncidentsList(db, ownIncidentId);
  return list
    ? `This channel is for ${ownIncidentId}, and "the other incident" could be any of the others, so I didn't change anything. Send it in the channel of the incident you mean: ${list}. If you meant ${ownIncidentId}, say so by id.`
    : `This channel is for ${ownIncidentId} and no other incident is open, so I didn't change anything. If you meant ${ownIncidentId}, say so by id.`;
}

/**
 * The open incidents, for a question asked outside any incident channel (#188).
 * Drills are left out, as on the web Status page.
 *
 * With `otherThan` set, the question was asked inside that incident's channel
 * ("what other incidents are open?", #299): that incident is left out and the
 * wording says "other". Asked from a drill's channel, other open drills are
 * listed too, marked as drills, so a drill can exercise this.
 */
export async function openIncidentsAnswer(env: Env, db: D1Db, opts: { otherThan?: string } = {}): Promise<string> {
  const own = opts.otherThan;
  const ownRow = own
    ? await db.get<{ is_drill: number | null; status: string }>("SELECT is_drill, status FROM incidents WHERE id = ?", [own])
    : null;
  const ownIsDrill = Boolean(ownRow?.is_drill);
  const rows = await db.all<{
    id: string;
    name: string;
    severity: string | null;
    status: string;
    channel: string | null;
    is_drill: number | null;
  }>(
    `SELECT i.id AS id, i.name AS name, i.severity AS severity, i.status AS status, c.channel AS channel,
            COALESCE(i.is_drill, 0) AS is_drill
       FROM incidents i
       LEFT JOIN incident_channels c ON c.incident_id = i.id
      WHERE i.status != 'resolved'
      ORDER BY i.created_at DESC`,
    [],
  );
  // One line per incident even if it somehow has two channel rows.
  const seen = new Set<string>();
  const open = rows.filter((r) => {
    if (r.id === own || (r.is_drill && !ownIsDrill) || seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });
  const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
  const all = base ? ` All incidents: <${base}/incidents|Incidents>.` : "";
  if (open.length === 0) {
    if (own) {
      // Asked in a channel whose incident is already resolved, nothing is open at all.
      const only = ownRow && ownRow.status !== "resolved" ? `; ${own} is the only one` : "";
      return `No other incidents are open right now${only}.${all}`;
    }
    return `No incidents are open right now. To start one, run \`/incident declare <what's wrong>\` or mention me with \`declare <what's wrong>\`.${all}`;
  }
  const SHOWN = 10;
  const lines = open.slice(0, SHOWN).map((r) => {
    const sev = r.severity ? `${sevCode(r.severity)} ` : "";
    const where = r.channel ? ` in <#${r.channel}>` : "";
    const name = escapeMrkdwn(r.name);
    const label = base ? `<${base}/incidents/${r.id}|${r.id}>` : r.id;
    const drill = r.is_drill ? " _(drill)_" : "";
    return `• ${label} ${sev}*${name}* (${r.status})${drill}${where}`;
  });
  if (open.length > SHOWN) lines.push(`…and ${open.length - SHOWN} more.`);
  const other = own ? "other " : "";
  const n = open.length === 1 ? `1 ${other}incident is` : `${open.length} ${other}incidents are`;
  return `${n} open right now:\n${lines.join("\n")}\nAsk about one by its id, for example "what's the status of ${open[0].id}?".${all}`;
}

/**
 * Answer a question asked in one incident's channel that names another known
 * incident (#207). Returns undefined (the caller carries on as usual) when the
 * text is not a question, names no incident, names this channel's own
 * incident, or names one with no channel. Never mutates anything.
 */
async function answerAboutOtherIncident(
  env: Env,
  db: D1Db,
  event: SlackEvent,
  ownIncidentId: string,
): Promise<RouteResult | undefined> {
  const text = event.text ?? "";
  if (!isQuestion(text) && !isSummaryRequest(text)) return undefined;
  // The first known incident named that is not this channel's own, wherever it
  // comes in the question ("does INC-1 share a cause with INC-2?", #479).
  const other = await otherIncidentNamed(db, text, ownIncidentId);
  if (!other) return undefined;
  const otherId = other.incidentId;
  const target = { channel: other.channel };
  // The model gets both records, each labelled, so a question that compares
  // the two ("is this related to INC-n? who leads each?") can be answered (#300).
  const answer = await answerMention(env, otherId, stripMention(text) || "what's the status?", {
    askedFromIncidentId: ownIncidentId,
  });
  await buildRouterSlack(env)
    .postMessage(
      event.channel as string,
      `<@${event.user ?? "there"}> ${answer}\n_For commands on ${otherId}, use <#${target.channel}>._`,
      answerThreadTs(event),
    )
    .catch(() => {});
  return { action: "answered", incidentId: otherId, channelId: event.channel, intent: "other-incident" };
}

/**
 * Reply to an @-mention outside any incident channel (#148). Never mutates an
 * incident from here: a command is pointed at the incident's own channel. A
 * question or summary request that names a known incident ("what's the status
 * of INC-43?", "summarize INC-43") is answered from that incident's record,
 * with a pointer to its channel.
 */
/**
 * Post the bot's threaded answer to an @mention and keep it in the incident's
 * transcript (#559), like every other bot post, so the web detail page and the
 * report show the whole conversation. Best-effort.
 */
async function postRecordedAnswer(env: Env, incidentId: string, event: SlackEvent, text: string): Promise<void> {
  const ts = await buildRouterSlack(env).postMessage(event.channel as string, text, answerThreadTs(event)).catch(() => undefined);
  if (ts === undefined) return;
  const { recordIncidentMessage } = await import("../incidents/messages");
  await recordIncidentMessage(new D1Db(env.DB), incidentId, { kind: "bot", text, ts });
}

async function replyOutsideIncident(env: Env, db: D1Db, event: SlackEvent): Promise<RouteResult> {
  const channel = event.channel as string;
  const who = `<@${event.user ?? "there"}>`;
  const text = event.text ?? "";
  const incidentId = mentionedIncidentId(text);
  const target = incidentId
    ? await db.get<{ channel: string }>(
        "SELECT channel FROM incident_channels WHERE incident_id = ? ORDER BY created_at DESC LIMIT 1",
        [incidentId],
      )
    : null;
  let reply: string;
  // A summary only reads, so it is answered like a question (#801).
  if (incidentId && target && (isQuestion(text) || isSummaryRequest(text))) {
    // A second known incident named ("is INC-1 or INC-2 more severe?") is given
    // to the model too, so it can answer about both (#479).
    const second = await otherIncidentNamed(db, text, incidentId);
    const answer = await answerMention(env, incidentId, stripMention(text) || "what's the status?", {
      alsoNamedIncidentId: second?.incidentId,
    });
    const where = second
      ? `use <#${target.channel}> for ${incidentId} and <#${second.channel}> for ${second.incidentId}`
      : `use <#${target.channel}>`;
    reply = `${who} ${answer}\n_For commands, ${where}._`;
  } else if (incidentId && target) {
    reply = `${who} This isn't an incident channel, so I didn't change anything. Run commands for ${incidentId} in <#${target.channel}>.`;
  } else if (incidentId) {
    reply = `${who} I can't find ${incidentId}. Check the id, or run commands in the incident's own channel.`;
  } else if (isQuestion(text)) {
    // A general question ("what incidents are open right now?") gets an answer,
    // not a refusal: the open incidents, like the web Status page (#188).
    reply = `${who} ${await openIncidentsAnswer(env, db)}`;
  } else {
    reply = `${who} This isn't an incident channel, so I didn't change anything. Run commands in the incident's own channel, or start a new one with \`/incident declare <what's wrong>\`.`;
  }
  await buildRouterSlack(env).postMessage(channel, reply, answerThreadTs(event)).catch(() => {});
  return { action: "answered", incidentId: target ? incidentId : undefined, channelId: channel, intent: "outside-incident" };
}
