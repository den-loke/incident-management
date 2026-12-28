/// <reference types="@cloudflare/workers-types" />
// Agentic @-mention answering. The classifier (intent.ts) handles MUTATING
// instructions (update / status / severity / escalate / resolve) determinis-
// tically. Everything else — questions like "who's the eng lead?", "when did
// this start?", "what's the on-call?", "how bad is it?", "what's happened so
// far?" — used to fall to a single canned "I didn't catch that" reply. This is
// what made the bot feel non-agentic.
//
// This module answers those questions in natural language, GROUNDED in the
// incident's real state (status, severity, roles, timeline, durations, on-call)
// so the bot is a genuine assistant in-channel, not a command parser with a
// help string. Injectable like the Summarizer/Classifier so tests are offline
// and deterministic.

import { loadRecentChat, type RecentChat } from "./recentChat";
import type { Env } from "../env";
import { recordAiCall } from "../ai/usage";
import { fastModel, noReasoning } from "../ai/models";
import { D1Db } from "../status/d1";
import { getIncidentDetail } from "./read";
import { RoleStore } from "../roles/store";
import { ROLE_LABEL, type IncidentRole } from "../roles/types";
import { SEVERITY_LABEL } from "../status/types";
import { deriveDurationsSeconds } from "./durations";
import { loadIncidentMaintenance } from "../maintenance/overlap";
import { regionsLabel, type RegionId } from "./regions";
import { PostmortemStore } from "../postmortem/store";
import { isOverdueAt } from "../postmortem/due";
import { markdownToMrkdwn, neutralizeBroadcasts } from "../slack/escape";
import { buildClient, setClientOverride } from "../clients/deps";
import { resolvedNotice } from "./openGuard";

const OPENAI_API = "https://api.openai.com/v1/chat/completions";

/** A compact, fully-grounded snapshot of one incident for the answerer. */
export interface IncidentContext {
  incidentId: string;
  name: string;
  status: string;
  severity: string;
  routingPath: string;
  createdAt: string;
  resolvedAt: string | null;
  /** When this snapshot was taken (#693): the model has no clock of its own. */
  now?: string;
  roles: { role: string; holder: string }[];
  onCall: string | null;
  durations: {
    total_seconds: number | null;
    time_to_identify_seconds: number | null;
    time_to_resolve_seconds: number | null;
    time_to_detect_seconds?: number | null;
    total_from_start_seconds?: number | null;
  };
  timeline: { at: string; status: string; body: string }[];
  /**
   * What people have said in the incident channel recently (#554), newest last.
   * Discussion, not official updates. Undefined when it wasn't loaded (e.g. the
   * other incident in a two-incident question).
   */
  chat?: RecentChat;
  /**
   * IANA time zone the context's times are shown in (#458): the workspace's
   * ONCALL_TZ, else UTC. Every time carries its date and zone, so the model
   * never shortens one to a bare clock time.
   */
  timeZone?: string;
  /**
   * Planned maintenance windows that overlap this incident or ended in the hour
   * before it was declared (#286). All of them, not narrowed by region or
   * component, so "is any maintenance open right now?" has a factual answer.
   */
  maintenance?: {
    title: string;
    startsAt: string;
    endsAt: string;
    inProgress: boolean;
    regions: string;
    components: string;
  }[];
  /**
   * The saved post-mortem and its action items (#307), so "who has the
   * follow-ups?" and "is the write-up out?" are answered from the record
   * instead of guessed from the timeline. Null when none has been saved yet;
   * left undefined when it could not be loaded.
   */
  postmortem?: {
    status: string;
    updatedAt: string;
    publishedAt: string | null;
    summary: string;
    impact: string;
    rootCause: string;
    contributingFactors: string;
    actionItems: {
      description: string;
      owner: string | null;
      dueAt: string | null;
      done: boolean;
      /** Worked out in code, never left to the model (#693). */
      overdue?: boolean;
    }[];
  } | null;
  /**
   * Set when the question was asked in ANOTHER incident's channel and named
   * this one (#300): a short record of the incident the person is standing in,
   * so "this", "each" and "which started first" can be answered about both.
   * Also set, with `inChannel: false`, when a question asked outside any
   * incident channel names two incidents (#479): then it is simply the other
   * one named, and neither is "this" incident.
   */
  askedFrom?: {
    /** False when the question was asked outside any incident channel (#479). */
    inChannel?: boolean;
    incidentId: string;
    name: string;
    status: string;
    severity: string;
    createdAt: string;
    resolvedAt: string | null;
    roles: { role: string; holder: string }[];
    latestUpdate: { at: string; status: string; body: string } | null;
  };
}

/**
 * A readable, unambiguous time for the context (#458): "13 Dec 2026, 02:21 UTC"
 * or "13 Dec 2026, 13:21 AEDT". Unparseable input is returned unchanged; an
 * unknown zone falls back to UTC.
 */
export function readableTime(iso: string, timeZone = "UTC"): string {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return iso;
  const format = (tz: string) =>
    new Intl.DateTimeFormat("en-AU", {
      timeZone: tz,
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    }).formatToParts(d);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = format(timeZone);
  } catch {
    parts = format("UTC");
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("day")} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")} ${get("timeZoneName")}`;
}

function fmtDuration(seconds: number | null): string {
  if (seconds == null) return "n/a";
  if (seconds < 60) return `${seconds}s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * Keep free text in the context short (the full write-up lives on the web) and
 * defuse broadcasts: post-mortem text is typed on the web and the model may
 * quote it back into the channel.
 */
function clip(text: string | null | undefined, max = 600): string {
  const t = neutralizeBroadcasts((text ?? "").trim());
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Done, open, or open with whether its due day has ended (#693). */
function itemState(a: { dueAt: string | null; done: boolean; overdue?: boolean }): string {
  if (a.done) return "DONE";
  if (a.overdue) return "open, OVERDUE";
  return a.dueAt ? "open, not overdue" : "open";
}

/** The post-mortem section of the rendered context (#307). */
function renderPostmortem(pm: IncidentContext["postmortem"], t: (iso: string) => string): string {
  if (pm === undefined) return "  (could not be loaded; say you can't tell rather than that there is none)";
  if (pm === null) return "  (none saved yet: no draft, nothing published, no action items)";
  const state =
    pm.status === "published"
      ? `PUBLISHED${pm.publishedAt ? ` at ${t(pm.publishedAt)}` : ""}`
      : `DRAFT, not published yet (last saved ${t(pm.updatedAt)}); its wording may still change`;
  const items = pm.actionItems.length
    ? pm.actionItems
        .map(
          (a, i) =>
            `    ${i + 1}. ${a.description} | owner: ${a.owner ?? "nobody yet"} | ` +
            `due: ${a.dueAt ?? "no date"} | ${itemState(a)}`,
        )
        .join("\n")
    : "    (none)";
  return [
    `  State: ${state}`,
    `  Summary: ${pm.summary || "(empty)"}`,
    `  Impact: ${pm.impact || "(empty)"}`,
    `  Root cause: ${pm.rootCause || "(empty)"}`,
    `  Contributing factors & learnings: ${pm.contributingFactors || "(empty)"}`,
    `  Action items (${pm.actionItems.length}):\n${items}`,
  ].join("\n");
}

/** Build the grounded context for an incident. Null if the incident is unknown. */
export async function buildIncidentContext(
  env: Env,
  incidentId: string,
): Promise<IncidentContext | null> {
  const detail = await getIncidentDetail(env, incidentId);
  if (!detail) return null;

  const db = new D1Db(env.DB);
  const roleRows = await new RoleStore(db).list(incidentId);
  const roles = roleRows.map((r) => ({
    role: ROLE_LABEL[r.role as IncidentRole] ?? r.role,
    holder: r.slack_user_id,
  }));

  // On-call is best-effort context; a missing rotation must not fail an answer.
  let onCall: string | null = null;
  try {
    // In a drill, "who is on call" is the drill on-call, never the real rotation (#317).
    const { onCallFor } = await import("./drillPolicy");
    const r = await onCallFor(env, incidentId);
    // A real Slack user id becomes a working mention; a bare name stays plain
    // text and is flagged so the model does not wrap it as <@name> (#236).
    if (r) onCall = /^[UW][A-Z0-9]{6,}$/.test(r.id) ? `<@${r.id}>` : `${r.name} (name only, not a Slack mention: write it as plain text)`;
  } catch {
    /* no rotation configured — leave null */
  }

  // Planned maintenance is best-effort context too.
  const windows = await loadIncidentMaintenance(env, detail, { narrow: false });
  let componentNames = new Map<string, string>();
  if (windows.some((w) => w.components.length)) {
    try {
      const rows = await db.all<{ id: string; name: string }>("SELECT id, name FROM components");
      componentNames = new Map(rows.map((c) => [c.id, c.name]));
    } catch {
      /* fall back to ids */
    }
  }

  // The post-mortem is best-effort context as well: a failed read leaves it
  // out (undefined) rather than claiming there is none.
  const now = new Date();
  let postmortem: IncidentContext["postmortem"];
  try {
    const pm = await new PostmortemStore(db).get(incidentId);
    postmortem = pm
      ? {
          status: pm.status,
          updatedAt: pm.updated_at,
          publishedAt: pm.published_at ?? null,
          summary: clip(pm.summary),
          impact: clip(pm.impact),
          rootCause: clip(pm.root_cause),
          contributingFactors: clip(pm.contributing_factors),
          actionItems: pm.action_items.map((a) => ({
            description: clip(a.description, 300),
            // A linked Slack user becomes a working mention; a typed name
            // stays plain text, as for the on-call above.
            owner: a.owner_slack_id
              ? `<@${a.owner_slack_id}>`
              : a.owner?.trim()
                ? `${clip(a.owner, 80)} (name only, not a Slack mention)`
                : null,
            dueAt: a.due_at ?? null,
            done: a.done,
            overdue: !a.done && isOverdueAt(a.due_at, now),
          })),
        }
      : null;
  } catch {
    /* leave undefined */
  }

  return {
    postmortem,
    incidentId: detail.id,
    name: detail.name,
    status: detail.status,
    severity: SEVERITY_LABEL[detail.severity] ?? detail.severity,
    routingPath: (detail as { routing_path?: string }).routing_path ?? "internal",
    createdAt: detail.created_at,
    resolvedAt: detail.resolved_at ?? null,
    now: now.toISOString(),
    roles,
    onCall,
    durations: deriveDurationsSeconds(detail),
    timeZone: env.ONCALL_TZ || "UTC",
    timeline: detail.updates.map((u) => ({
      at: u.created_at,
      // The opened entry (#594) and facts (#600) are labelled as such, not with a status.
      status: u.event ?? u.status,
      body:
        u.event === "fact"
          ? `${u.body} (recorded by ${u.added_by ?? "someone"}${u.added_later ? ", added later" : ""})`
          : u.body,
    })),
    maintenance: windows.map((w) => ({
      title: w.title,
      startsAt: w.starts_at,
      endsAt: w.ends_at,
      inProgress: w.in_progress,
      regions: regionsLabel(w.regions as RegionId[]),
      components: w.components.length
        ? w.components.map((id) => componentNames.get(id) ?? id).join(", ")
        : "none named",
    })),
  };
}

/** Render the context as a compact text block for the model / the fake. */
export function renderContext(ctx: IncidentContext): string {
  const t = (iso: string) => readableTime(iso, ctx.timeZone);
  const roleLines = ctx.roles.length
    ? ctx.roles.map((r) => `  ${r.role}: <@${r.holder}>`).join("\n")
    : "  (none claimed)";
  const timeline = ctx.timeline.length
    ? ctx.timeline.map((u) => `  [${t(u.at)}] (${u.status}) ${u.body}`).join("\n")
    : "  (no updates yet)";
  const maintenance = ctx.maintenance?.length
    ? ctx.maintenance
        .map(
          (m) =>
            `  "${m.title}": ${m.inProgress ? "IN PROGRESS now" : "finished"}, ` +
            `${t(m.startsAt)} to ${t(m.endsAt)}; regions: ${m.regions}; components: ${m.components}`,
        )
        .join("\n")
    : "  (none during this incident or in the hour before it was declared)";
  const lines = [
    `Incident ${ctx.incidentId}: ${ctx.name}`,
    ...(ctx.now ? [`Time now: ${t(ctx.now)}`] : []),
    `Current state (live from the incident record, as of now):`,
    `Status: ${ctx.status}`,
    `Severity: ${ctx.severity}`,
    `Routing: ${ctx.routingPath}`,
    `Declared: ${t(ctx.createdAt)}`,
    `Resolved: ${ctx.resolvedAt ? t(ctx.resolvedAt) : "not resolved"}`,
    `On-call right now (from the on-call rotation; not the same as the incident roles below): ${ctx.onCall ?? "no rotation configured"}`,
    `Time to identify: ${fmtDuration(ctx.durations.time_to_identify_seconds)}`,
    `Time to resolve: ${fmtDuration(ctx.durations.time_to_resolve_seconds)}`,
    `Total duration: ${fmtDuration(ctx.durations.total_seconds)}`,
    // Only when someone set when the problem really began (#606).
    ...(ctx.durations.time_to_detect_seconds !== null && ctx.durations.time_to_detect_seconds !== undefined
      ? [
          `Time to detect (problem started → incident raised): ${fmtDuration(ctx.durations.time_to_detect_seconds)}`,
          `Total since the problem started: ${fmtDuration(ctx.durations.total_from_start_seconds ?? null)}`,
        ]
      : []),
    `Roles:\n${roleLines}`,
    `Planned maintenance windows (from the maintenance schedule; overlapping is not proof of cause):\n${maintenance}`,
    `Timeline, by when things happened (the (opened) entry, the official posted updates, and (fact) entries people recorded):\n${timeline}`,
    ...(ctx.chat ? renderChat(ctx, t) : []),
    `Post-mortem and follow-up action items (the saved write-up; the only source for action items, their owners and due dates):\n${renderPostmortem(ctx.postmortem, t)}`,
  ];
  const home = ctx.askedFrom;
  if (!home) return lines.join("\n");
  // Two incidents, each labelled, so "this" means the channel's own one (#300).
  const homeRoles = home.roles.length
    ? home.roles.map((r) => `  ${r.role}: <@${r.holder}>`).join("\n")
    : "  (none claimed)";
  const latest = home.latestUpdate
    ? `[${t(home.latestUpdate.at)}] (${home.latestUpdate.status}) ${home.latestUpdate.body}`
    : "(no updates yet)";
  const inChannel = home.inChannel !== false;
  return [
    inChannel
      ? `THE INCIDENT ASKED ABOUT (named in the question; it is NOT the channel the question was asked in):`
      : `THE FIRST INCIDENT NAMED IN THE QUESTION (asked outside any incident channel):`,
    ...lines,
    ``,
    inChannel
      ? `THIS INCIDENT (the channel the question was asked in; "this", "here", "ours" and "we" mean this one):`
      : `THE OTHER INCIDENT NAMED IN THE QUESTION (asked outside any incident channel, so neither is "this" one):`,
    `Incident ${home.incidentId}: ${home.name}`,
    `Current state (live from the incident record, as of now):`,
    `Status: ${home.status}`,
    `Severity: ${home.severity}`,
    `Declared: ${t(home.createdAt)}`,
    `Resolved: ${home.resolvedAt ? t(home.resolvedAt) : "not resolved"}`,
    `Roles:\n${homeRoles}`,
    `Latest update: ${latest}`,
  ].join("\n");
}

/**
 * What the bot may offer to do next. Every change is refused once the incident
 * is resolved (openGuard.ts), so a resolved incident gets the same "declare a
 * new one" guidance the slash and web paths give, never a list of refused
 * actions (#444).
 */
function nextSteps(ctx: IncidentContext): string {
  return ctx.status === "resolved"
    ? resolvedNotice(ctx.incidentId)
    : "Ask me to post an update, change status/severity, escalate, summarize, or resolve.";
}

/**
 * Recent channel chat (#554), split at the latest timeline update or summary:
 * what was said since then is newer than anything on the timeline and must be
 * factored in, even though it isn't official (#559).
 */
function renderChat(ctx: IncidentContext, t: (iso: string) => string): string[] {
  const lines = ctx.chat?.lines ?? [];
  const fmt = (l: { at: string; user: string; text: string; inThread?: boolean }) =>
    `  [${t(l.at)}] <@${l.user}>${l.inThread ? " (in a thread)" : ""}: ${l.text}`;
  // Split at the latest posted update; the opened entry (#594) isn't one.
  const posted = ctx.timeline.filter((u) => u.status !== "opened" && u.status !== "fact" && u.status !== "started");
  const latest = posted.length ? posted[posted.length - 1].at : undefined;
  const since = latest ? lines.filter((l) => l.at > latest) : lines;
  const before = latest ? lines.filter((l) => l.at <= latest) : [];
  const header = "people talking in the incident channel, newest last; discussion, not official updates and not verified";
  // An empty chat section is left out altogether (#586): given a "(nothing
  // since the latest update)" line, the model remarks on it ("No newer channel
  // chat is listed").
  if (!latest) {
    return lines.length ? [`Recent channel chat (${header}):\n${lines.map(fmt).join("\n")}`] : [];
  }
  return [
    ...(since.length
      ? [
          `Channel chat SINCE the latest timeline update (${header}; NEWER than every update above, so it must be factored into the answer):\n` +
            since.map(fmt).join("\n"),
        ]
      : []),
    ...(before.length ? [`Earlier channel chat (before the latest timeline update):\n${before.map(fmt).join("\n")}`] : []),
  ];
}

/** The answerer's system prompt for this incident. */
export function answerSystemPrompt(ctx: IncidentContext): string {
  const canDo =
    ctx.status === "resolved"
      ? "If the context does not contain the answer, say so briefly. This " +
        "incident is RESOLVED: it cannot be reopened, updated, re-statused, " +
        "re-severitied, escalated or resolved again, so never offer any of " +
        "those. If someone asks to reopen it, says it is happening again, or " +
        "asks for any change, reply with exactly this guidance: " +
        `"${resolvedNotice(ctx.incidentId)}" `
      : "If the context does not contain the answer, say so briefly and " +
        "suggest what you CAN do (post an update, change status/severity, " +
        "escalate, summarize, or resolve). ";
  return (
    "You are the incident bot for a Slack incident channel. Answer the " +
    "responder's question about THIS incident, using ONLY the context " +
    "provided. Be concise (1-3 sentences), factual, and never invent " +
    "facts that are not in the context. " +
    canDo +
    "The Status, Severity and Resolved lines are the incident's live, " +
    "current values from its record: when asked for the status (\"what's " +
    "the status?\", \"is it resolved?\", \"where are we?\"), lead with " +
    "them, then add the latest timeline update if useful. Never say the " +
    "current status is unknown or not in the context. " +
    "The timeline starts with an (opened) entry: when the incident was " +
    "declared, by whom and at what severity; it is not an update, so never " +
    "call it the latest update. A (started) entry, when present, is when " +
    "the problem really began, possibly before the incident was raised. (fact) entries are things people recorded " +
    "as having happened at that time, possibly before the incident was " +
    "opened; use them for when things happened, but they are not status " +
    "updates and never the latest update. " +
    "The timeline holds the official posted updates (including the " +
    "automatic summaries). The channel chat, when present, is what people " +
    "have said in the channel: attribute it (\"<@U123> said the restart " +
    "fixed it\") and never present it as the official status, which only " +
    "the Status line and updates set. Chat listed SINCE the latest timeline " +
    "update is the newest information there is: always factor it in. When " +
    "it changes or contradicts the latest update or summary (the update says " +
    "a restart fixed it, and someone has since said it didn't), say so " +
    "plainly, as the main point, e.g. \"Status is still investigating. The " +
    "last update said the restart fixed it, but since then <@U123> said it " +
    "didn't.\" Never repeat an older claim as current when newer chat " +
    "contradicts it, and never say there's nothing new when there is chat " +
    "since the latest update. When asked for the latest (\"what's the " +
    "latest?\", \"any news?\"), give the official status, then what has " +
    "changed since the latest update. If no chat is listed, never claim " +
    "that nothing new has been said in the channel. " +
    "Answer only what was asked: never remark on what the context does " +
    "not include or on a section being empty or missing (no \"no newer " +
    "chat is listed\", no \"there are no maintenance windows\") unless " +
    "the question is about exactly that. " +
    "Every time in the context has its date and time zone; when you give " +
    "a time, keep the date and zone as written (e.g. \"13 Dec 2026, 02:21 " +
    "UTC\"), never a bare clock time. " +
    "Refer to people with their Slack mention as given (e.g. <@U123>). " +
    "When the context holds two incidents, the question was asked in " +
    "the channel of the one labelled THIS INCIDENT and names the other: " +
    "answer about both where the question compares or links them, name " +
    "each by its id, and do not claim they are related unless the " +
    "context shows it. When the two are labelled as the first and the " +
    "other incident named in the question, it was asked outside any " +
    "incident channel: answer about both, naming each by its id; you " +
    "have the record of each. " +
    "Questions about action items, follow-ups, their owners or due " +
    "dates, and about the post-mortem (whether one exists, draft or " +
    "published) are answered from the post-mortem section only, not " +
    "from the timeline; list every action item asked about, one per " +
    "line if there are several, and say when the write-up is a draft. " +
    "Each open action item with a due date is marked OVERDUE or not " +
    "overdue: that mark is the only source for what is overdue, so never " +
    "work it out from the dates, and when none is marked OVERDUE, say " +
    "nothing is overdue. " +
    "Format for Slack: use *single asterisks* for bold, never **double**; " +
    "no preamble, no markdown headings."
  );
}

export interface IncidentAnswerer {
  /** Answer a natural-language question grounded in the incident context. */
  answer(question: string, ctx: IncidentContext): Promise<string>;
}

/** Real OpenAI-backed answerer. Falls back to a deterministic summary on error. */
export class OpenAiIncidentAnswerer implements IncidentAnswerer {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    /** Counts one model call for usage reporting (#176). Never blocks. */
    private readonly onCall: () => Promise<void> = async () => {},
  ) {}

  async answer(question: string, ctx: IncidentContext): Promise<string> {
    await this.onCall();
    try {
      const res = await fetch(OPENAI_API, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          ...noReasoning(this.model), // quick calls: no reasoning tokens
          messages: [
            {
              role: "system",
              content: answerSystemPrompt(ctx),
            },
            { role: "user", content: `Context:\n${renderContext(ctx)}\n\nQuestion: ${question}` },
          ],
        }),
      });
      const data = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
        error?: { message?: string };
      };
      if (data.error) return fallbackAnswer(ctx);
      const text = data.choices?.[0]?.message?.content?.trim();
      return text ? markdownToMrkdwn(text) : fallbackAnswer(ctx);
    } catch {
      return fallbackAnswer(ctx);
    }
  }
}

/** A deterministic, grounded one-liner used when OpenAI is unavailable. */
export function fallbackAnswer(ctx: IncidentContext): string {
  const roles = ctx.roles.length
    ? ctx.roles.map((r) => `${r.role}: <@${r.holder}>`).join(", ")
    : "no roles claimed yet";
  const home = ctx.askedFrom;
  if (home) {
    // Asked from another incident's channel: one line for each, no commands
    // offered, since nothing can be changed on the named incident from here.
    const homeRoles = home.roles.length
      ? home.roles.map((r) => `${r.role}: <@${r.holder}>`).join(", ")
      : "no roles claimed yet";
    const homeLabel =
      home.inChannel === false
        ? `${home.incidentId} (${home.name})`
        : `This incident, ${home.incidentId} (${home.name}),`;
    return (
      `${ctx.incidentId} (${ctx.name}) is *${ctx.status}* at *${ctx.severity}*. ${roles}. ` +
      `${homeLabel} is *${home.status}* at *${home.severity}*. ${homeRoles}.`
    );
  }
  return (
    `${ctx.incidentId} (${ctx.name}) is *${ctx.status}* at *${ctx.severity}*. ` +
    `${roles}. ${ctx.timeline.length} update(s) so far. ` +
    nextSteps(ctx)
  );
}

/** Deterministic fake for tests / no-OpenAI dev — echoes grounded context. */
export class FakeIncidentAnswerer implements IncidentAnswerer {
  calls: { question: string; ctx: IncidentContext }[] = [];
  async answer(question: string, ctx: IncidentContext): Promise<string> {
    this.calls.push({ question, ctx });
    return fallbackAnswer(ctx);
  }
}

// --- Injection seam (mirrors the classifier seam in intent.ts). ---
export function __setIncidentAnswerer(f: ((env: Env) => IncidentAnswerer) | undefined): void {
  setClientOverride("incidentAnswerer", f);
}
export function buildIncidentAnswerer(env: Env): IncidentAnswerer {
  return buildClient<IncidentAnswerer>("incidentAnswerer", env, {
    fake: () => new FakeIncidentAnswerer(),
    // No API key: the rule-based fake, as before.
    real: () =>
      env.OPENAI_API_KEY
        ? new OpenAiIncidentAnswerer(env.OPENAI_API_KEY, fastModel(env), () => recordAiCall(env))
        : new FakeIncidentAnswerer(),
  });
}

/**
 * Answer an @-mention question in a mapped incident channel. Returns the reply
 * text (grounded), or a short fallback if the incident vanished. Called by the
 * router when the classifier returns `unknown` (i.e. not a mutating command).
 */
export async function answerMention(
  env: Env,
  incidentId: string,
  question: string,
  opts: {
    askedFromIncidentId?: string;
    alsoNamedIncidentId?: string;
    channelId?: string;
    questionTs?: string;
    /** The question's raw text and thread, so it's left out of the chat and its thread is read (#561). */
    questionText?: string;
    threadTs?: string;
  } = {},
): Promise<string> {
  const ctx = await buildIncidentContext(env, incidentId);
  if (!ctx) {
    return "I couldn't find this incident's details right now — try again in a moment.";
  }
  // What people have been saying in the incident's channel (#554), read live
  // so a message posted just before the question is included. Best-effort.
  ctx.chat = await loadRecentChat(env, incidentId, {
    channelId: opts.channelId,
    excludeTs: opts.questionTs,
    excludeText: opts.questionText,
    threadTs: opts.threadTs,
  })
    .catch(() => undefined);
  // Asked in another incident's channel: give the model that incident too, so
  // a question comparing the two is not answered from one record only (#300).
  // Asked outside any channel and naming a second incident: give it too (#479).
  const homeId = opts.askedFromIncidentId ?? opts.alsoNamedIncidentId;
  if (homeId && homeId !== incidentId) {
    const home = await buildIncidentContext(env, homeId);
    if (home) {
      ctx.askedFrom = {
        inChannel: opts.askedFromIncidentId !== undefined,
        incidentId: home.incidentId,
        name: home.name,
        status: home.status,
        severity: home.severity,
        createdAt: home.createdAt,
        resolvedAt: home.resolvedAt,
        roles: home.roles,
        latestUpdate: home.timeline.length ? home.timeline[home.timeline.length - 1] : null,
      };
    }
  }
  return buildIncidentAnswerer(env).answer(question, ctx);
}
