/// <reference types="@cloudflare/workers-types" />
import { configureSeverityScheme } from "./status/severityScheme";
import type { Env } from "./env";
import { auditSystem } from "./audit/log";
import type { SlackClient, SlackMessage } from "./clients/slack";
import type { Summarizer } from "./clients/openai";
import { WebApiSlackClient } from "./clients/slack";
import { OpenAiSummarizer } from "./clients/openai";
import { recordAiCall } from "./ai/usage";
import { smartModel } from "./ai/models";
import { FakeSlackClient } from "./clients/fakeSlack";
import { FakeSummarizer } from "./clients/fakeOpenai";
import type { StatusSink } from "./status/sink";
import type { IncidentStatus } from "./status/types";
import type { IncidentSeverity, RoutingPath } from "./status/types";
import { buildStatusSink } from "./status";
import { D1Db } from "./status/d1";
import { recordIncidentMessage } from "./incidents/messages";
import { scaledDurationMs } from "./timeScale";
import { neutralizeBroadcasts, type ChangeBy } from "./slack/escape";
import { isRepeatSummary } from "./incidents/summaryDedupe";
import { isDrillName } from "./incidents/drills";

/** Progress-update cadence. See docs/ARCHITECTURE.md §2. */
export const ALARM_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Local no-Slack dev: when AUTH_MODE=bypass the DO uses process-wide fake
 * Slack/OpenAI clients (singletons, so channel state persists across the DO's
 * requests within the isolate) instead of calling out. The status sink stays
 * REAL so the internal status page is written to the local D1.
 * See docs/ARCHITECTURE.md §4 (local dev) and the scripts/fake-incident harness.
 */
function isBypass(env: Env): boolean {
  return env.AUTH_MODE === "bypass";
}
let devSlack: FakeSlackClient | undefined;
let devSummarizer: FakeSummarizer | undefined;
function getDevSlack(): FakeSlackClient {
  return (devSlack ??= new FakeSlackClient(true));
}
function getDevSummarizer(): FakeSummarizer {
  return (devSummarizer ??= new FakeSummarizer(true));
}

/**
 * Test-only injection seam. In production this stays empty and the DO builds
 * real clients from env. Tests (which run in the same workerd isolate under
 * vitest-pool-workers) register fakes here before driving the DO, so no live
 * Slack / OpenAI / D1 network is touched. See docs/ARCHITECTURE.md §9.
 */
export interface IncidentClientOverrides {
  slack?: (env: Env) => SlackClient;
  summarizer?: (env: Env) => Summarizer;
  sink?: (env: Env) => StatusSink;
}
let overrides: IncidentClientOverrides = {};
export function __setIncidentClientOverrides(o: IncidentClientOverrides): void {
  overrides = o;
}
export function __resetIncidentClientOverrides(): void {
  overrides = {};
}

/** Persisted DO storage keys. */
const KEY = {
  incidentId: "incidentId",
  incidentName: "incidentName",
  channelId: "channelId",
  status: "status",
  lastMessageCount: "lastMessageCount", // legacy (pre lastSeenTs); no longer read
  lastSeenTs: "lastSeenTs", // newest channel message already covered by a summary
  lastPostedTs: "lastPostedTs", // ts of our last summary post (to learn our bot user id)
  botUser: "botUser", // our bot's Slack user id, learned from our own post in history
} as const;

interface DeclareCommand {
  cmd: "declare";
  name: string;
  body?: string;
  id?: string;
  severity?: IncidentSeverity;
  routingPath?: RoutingPath;
}
interface PostUpdateCommand {
  cmd: "postUpdate";
  body: string;
  status?: IncidentStatus;
  /** Refuse (no timeline, Slack or status change) if the incident is resolved. */
  requireOpen?: boolean;
  /** What to post in the channel instead of the raw body (e.g. a status-change notice). */
  announce?: string;
}
/** Severity change that must not land on a resolved incident (agent path). */
interface SetSeverityIfOpenCommand {
  cmd: "setSeverityIfOpen";
  severity: IncidentSeverity;
  /** Name of the agent making the change (#304). */
  agent?: ChangeBy;
}
interface SetRegionsIfOpenCommand {
  cmd: "setRegionsIfOpen";
  regions: string[];
  /** Name of the agent making the change (#304). */
  agent?: ChangeBy;
}
interface ResolveCommand {
  cmd: "resolve";
  body?: string;
}
interface MessageCommand {
  cmd: "message";
  user: string;
  text: string;
}
interface SummarizeCommand {
  cmd: "summarize";
}
type Command =
  | DeclareCommand
  | PostUpdateCommand
  | ResolveCommand
  | SetSeverityIfOpenCommand
  | SetRegionsIfOpenCommand
  | MessageCommand
  | SummarizeCommand;

/**
 * One Durable Object instance == one incident. See docs/ARCHITECTURE.md §2.
 * Owns per-incident state and the 15-min progress-update alarm.
 *
 * Slack + OpenAI + the StatusSink are reached through the protected `build*`
 * factories so tests can subclass this DO and inject fakes without a live
 * Slack/OpenAI/D1 (see test/incident.test.ts and docs/ARCHITECTURE.md §9).
 */
export class Incident implements DurableObject {
  constructor(
    protected readonly state: DurableObjectState,
    protected readonly env: Env,
  ) {
    configureSeverityScheme(env); // labels in the workspace's severity scheme (#381)
  }

  // --- injectable seams (overridden in tests via __setIncidentClientOverrides) ---
  protected buildSlack(): SlackClient {
    if (overrides.slack) return overrides.slack(this.env);
    if (isBypass(this.env)) return getDevSlack();
    return new WebApiSlackClient(this.env.SLACK_BOT_TOKEN);
  }
  protected buildSummarizer(): Summarizer {
    if (overrides.summarizer) return overrides.summarizer(this.env);
    if (isBypass(this.env)) return getDevSummarizer();
    return new OpenAiSummarizer(this.env.OPENAI_API_KEY, smartModel(this.env));
  }
  protected buildSink(): StatusSink {
    if (overrides.sink) return overrides.sink(this.env);
    return buildStatusSink(new D1Db(this.env.DB), this.env);
  }

  /** D1 handle for the conversation transcript (migration 0020). */
  private transcriptDb(): D1Db {
    return new D1Db(this.env.DB);
  }

  /**
   * Post a message to the channel AND record it in the unified transcript as a
   * 'bot' post. Every outbound DO post goes through here so the transcript is
   * complete. Recording is best-effort (never blocks the post).
   */
  private async postAndRecord(
    slack: SlackClient,
    incidentId: string,
    channelId: string,
    text: string,
  ): Promise<string> {
    // Bodies are typed by people (Slack, web) or agents (MCP): defuse broadcasts.
    text = neutralizeBroadcasts(text);
    const ts = await slack.postMessage(channelId, text);
    await recordIncidentMessage(this.transcriptDb(), incidentId, { kind: "bot", text });
    return ts;
  }

  /**
   * Post an auto-generated summary as a small, labelled "📝 Current summary"
   * note (a context block) rather than a full-size message that reads like a
   * second copy of whatever was said just before, and mirror it on the pinned
   * card. Recorded in the transcript like every other bot post.
   */
  private async postCurrentSummary(
    slack: SlackClient,
    incidentId: string,
    channelId: string,
    summary: string,
  ): Promise<string> {
    const text = neutralizeBroadcasts(summary);
    const { currentSummaryBlock, refreshDashboard } = await import("./incidents/dashboard");
    const ts = await slack.postBlocks(channelId, `:memo: Current summary: ${text}`, [currentSummaryBlock(text)]);
    await recordIncidentMessage(this.transcriptDb(), incidentId, { kind: "bot", text });
    try {
      await new D1Db(this.env.DB).run(
        "UPDATE incidents SET current_summary = ?, current_summary_at = ? WHERE id = ?",
        [text, new Date().toISOString(), incidentId],
      );
      await refreshDashboard(this.env, incidentId);
    } catch {
      /* non-fatal: the card is a mirror; the summary is already posted */
    }
    return ts;
  }

  /**
   * Remember what a summary covered, so the next tick only reacts to activity
   * that came after it, and never to our own posts (which would make every
   * summary trigger the next one).
   */
  private async markSummarized(messages: SlackMessage[], postedTs?: string): Promise<void> {
    const newest = Math.max(Number(postedTs) || 0, ...messages.map((m) => Number(m.ts) || 0));
    await this.state.storage.put(KEY.lastSeenTs, String(newest));
    if (postedTs) await this.state.storage.put(KEY.lastPostedTs, postedTs);
  }

  /**
   * Channel messages newer than the last summary, excluding our bot's own posts
   * and messages addressed to the bot ("@bot what's going on?", "@bot set
   * severity…"): the bot answers or acts on those directly, so they must not
   * also set off an auto-summary that lands right under the answer.
   */
  private async freshMessages(messages: SlackMessage[]): Promise<SlackMessage[]> {
    let botUser = await this.state.storage.get<string>(KEY.botUser);
    if (!botUser) {
      const posted = await this.state.storage.get<string>(KEY.lastPostedTs);
      const own = posted ? messages.find((m) => m.ts === posted) : undefined;
      if (own?.user && own.user !== "unknown") {
        botUser = own.user;
        await this.state.storage.put(KEY.botUser, botUser);
      }
    }
    const lastSeen = Number((await this.state.storage.get<string>(KEY.lastSeenTs)) ?? "0") || 0;
    return messages.filter(
      (m) =>
        (Number(m.ts) || 0) > lastSeen &&
        (!botUser || (m.user !== botUser && !m.text.trimStart().startsWith(`<@${botUser}>`))),
    );
  }

  /**
   * Internal command API. The front Worker routes to a DO stub via fetch();
   * the body is a JSON Command. Not a public HTTP surface.
   */
  async fetch(request: Request): Promise<Response> {
    let command: Command;
    try {
      command = (await request.json()) as Command;
    } catch {
      return json({ error: "bad_json" }, 400);
    }

    switch (command.cmd) {
      case "declare":
        return json(await this.declare(command));
      case "postUpdate": {
        if (!command.requireOpen) return json(await this.postUpdate(command.body, command.status, command.announce));
        // Open-only check and the write run as one exclusive section, and resolve
        // is exclusive too, so a resolve can never land between check and write.
        const { body, status, announce } = command;
        return json(
          await this.exclusive(async () => {
            if (await this.isResolved()) return { ok: false as const, reason: "resolved" as const };
            return this.postUpdate(body, status, announce);
          }),
        );
      }
      case "setSeverityIfOpen": {
        const { severity, agent } = command;
        return json(
          await this.exclusive(async () => {
            if (await this.isResolved()) return { ok: false as const, reason: "resolved" as const };
            const incidentId = await this.requireIncidentId();
            const { setSeverity } = await import("./incidents/severity");
            const outcome = await setSeverity(this.env, incidentId, severity, undefined, { agent });
            if (outcome === "resolved") return { ok: false as const, reason: "resolved" as const };
            return outcome === "not_found" ? { ok: false as const, reason: "not_found" as const } : { ok: true as const };
          }),
        );
      }
      case "setRegionsIfOpen": {
        const { regions, agent } = command;
        return json(
          await this.exclusive(async () => {
            if (await this.isResolved()) return { ok: false as const, reason: "resolved" as const };
            const incidentId = await this.requireIncidentId();
            const { setIncidentRegions, parseRegions } = await import("./regions");
            const outcome = await setIncidentRegions(this.env, incidentId, parseRegions(regions), undefined, { agent });
            if (outcome === "resolved") return { ok: false as const, reason: "resolved" as const };
            return outcome === "not_found" ? { ok: false as const, reason: "not_found" as const } : { ok: true as const };
          }),
        );
      }
      case "resolve": {
        const { body } = command;
        return json(await this.exclusive(() => this.resolve(body)));
      }
      case "message":
        // Inbound human channel activity — capture it into the unified transcript
        // (migration 0020) so the report + detail page have the full conversation.
        // Best-effort; still keeps the alarm alive via its own schedule.
        {
          const incId = await this.state.storage.get<string>(KEY.incidentId);
          if (incId) {
            await recordIncidentMessage(this.transcriptDb(), incId, {
              kind: "human",
              text: command.text,
              slackUserId: command.user,
            });
          }
        }
        return json({ ok: true });
      case "summarize":
        return json(await this.summarizeNow());
      default:
        return json({ error: "unknown_command" }, 400);
    }
  }

  /**
   * Declare a new incident: open it in the status sink, create the Slack
   * incident channel, persist ids to DO storage, and arm the 15-min alarm.
   */
  private async declare(
    cmd: DeclareCommand,
  ): Promise<{ incidentId: string; channelId: string }> {
    const existing = await this.state.storage.get<string>(KEY.incidentId);
    if (existing) {
      // Idempotent: a DO only ever declares once.
      const channelId = (await this.state.storage.get<string>(KEY.channelId))!;
      return { incidentId: existing, channelId };
    }

    const sink = this.buildSink();
    const slack = this.buildSlack();

    const incident = await sink.openIncident({
      id: cmd.id,
      name: cmd.name,
      body: cmd.body,
      severity: cmd.severity,
      routingPath: cmd.routingPath,
    });
    const channelId = await slack.createChannel(channelName(incident.id, isDrillName(cmd.name)));
    if (cmd.body) {
      await this.postAndRecord(slack, incident.id, channelId, `:rotating_light: ${cmd.body}`);
    }

    await this.state.storage.put({
      [KEY.incidentId]: incident.id,
      [KEY.incidentName]: incident.name,
      [KEY.channelId]: channelId,
      [KEY.status]: incident.status,
      [KEY.lastMessageCount]: 0,
    });

    await this.state.storage.setAlarm(Date.now() + scaledDurationMs(this.env, ALARM_INTERVAL_MS));

    return { incidentId: incident.id, channelId };
  }

  /** Append an explicit update, persist it, and post it to the channel. */
  private async postUpdate(
    body: string,
    status?: IncidentStatus,
    announce?: string,
  ): Promise<{ ok: true }> {
    const incidentId = await this.requireIncidentId();
    const channelId = (await this.state.storage.get<string>(KEY.channelId))!;
    const nextStatus =
      status ??
      (await this.state.storage.get<IncidentStatus>(KEY.status)) ??
      "monitoring";

    const sink = this.buildSink();
    await sink.appendIncidentUpdate(incidentId, body, nextStatus);
    await this.state.storage.put(KEY.status, nextStatus);

    const slack = this.buildSlack();
    await this.postAndRecord(slack, incidentId, channelId, announce ?? body);
    await this.proposeStatuspage(slack, incidentId, body, nextStatus);

    return { ok: true };
  }

  /**
   * Offer a human-written update for Statuspage, behind the 👍 gate (invariant
   * 6). A no-op unless Statuspage is configured and severity meets the
   * threshold. Best-effort: never fails the update itself.
   */
  private async proposeStatuspage(slack: SlackClient, incidentId: string, body: string, status: IncidentStatus): Promise<void> {
    try {
      const { proposeStatuspageUpdate } = await import("./status/statuspageGate");
      await proposeStatuspageUpdate(this.env, slack, incidentId, { body, status });
    } catch {
      /* non-fatal */
    }
  }

  /**
   * In-memory mutex for this incident. Resolve and the open-only agent writes
   * run through it, so a resolve can't interleave between an agent's open-only
   * check and its write (the DO is single-threaded; interleaving only happens
   * at awaits, which this chain serializes). Not blockConcurrencyWhile: that
   * also gates unrelated events and outbound callbacks, and times out.
   */
  private lockTail: Promise<unknown> = Promise.resolve();
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockTail.then(fn, fn);
    this.lockTail = run.catch(() => undefined);
    return run;
  }

  /**
   * Whether this incident is resolved, per D1 (the source of truth) or DO
   * storage. Only meaningful inside exclusive(), where resolve can't interleave.
   */
  private async isResolved(): Promise<boolean> {
    if ((await this.state.storage.get<IncidentStatus>(KEY.status)) === "resolved") return true;
    const incidentId = await this.state.storage.get<string>(KEY.incidentId);
    if (!incidentId) return false;
    const row = await new D1Db(this.env.DB).get<{ status: string }>(
      "SELECT status FROM incidents WHERE id = ?",
      [incidentId],
    );
    return row?.status === "resolved";
  }

  /** Resolve the incident, post a final update, and stop the alarm loop. */
  private async resolve(body?: string): Promise<{ ok: true; already?: true }> {
    // Idempotent: a second resolve (a duplicate confirm, a retry) must not post
    // "Incident resolved" again or add another Resolved timeline entry.
    if (await this.isResolved()) return { ok: true, already: true };
    const incidentId = await this.requireIncidentId();
    const channelId = (await this.state.storage.get<string>(KEY.channelId))!;

    const sink = this.buildSink();
    await sink.appendIncidentUpdate(
      incidentId,
      body ?? "Incident resolved.",
      "resolved",
    );
    await this.state.storage.put(KEY.status, "resolved");

    const slack = this.buildSlack();
    await this.postAndRecord(slack, incidentId, channelId, body ? `:white_check_mark: *Incident resolved.* ${body}` : ":white_check_mark: *Incident resolved.*");
    await this.proposeStatuspage(slack, incidentId, body ?? "This incident has been resolved.", "resolved");

    // Stop the loop: cancel any pending alarm so alarm() never reschedules.
    await this.state.storage.deleteAlarm();

    return { ok: true };
  }

  /**
   * On-demand summary (conversational "@bot summarize"/"update please"): pull
   * recent channel messages, summarize, append as an update, and post it now —
   * independent of the 15-min alarm cadence. Always posts (unlike the alarm,
   * which only posts on new activity).
   */
  private async summarizeNow(): Promise<{ ok: true }> {
    const incidentId = await this.requireIncidentId();
    const channelId = (await this.state.storage.get<string>(KEY.channelId))!;
    const incidentName =
      (await this.state.storage.get<string>(KEY.incidentName)) ?? "Incident";

    // A resolved incident is closed: a late summary must not append an update,
    // which would restamp resolved_at/closed_at and skew MTTR (#156).
    const status = await this.currentStatus(incidentId);
    if (status === "resolved") return { ok: true };

    const slack = this.buildSlack();
    const messages = await slack.history(channelId);
    const body = await this.buildSummarizer().summarize(incidentName, messages);

    // A summary reports progress; it never changes the lifecycle status. The
    // model call takes seconds, so re-read the status under the resolve lock:
    // a resolve that landed meanwhile must not be overwritten (#193).
    await this.exclusive(async () => {
      if (await this.isResolved()) return;
      const now = await this.currentStatus(incidentId);
      await this.buildSink().appendIncidentUpdate(incidentId, body, now);
      await this.state.storage.put(KEY.status, now);
      const postedTs = await this.postAndRecord(slack, incidentId, channelId, body);
      await this.markSummarized(messages, postedTs);
    });
    return { ok: true };
  }

  /**
   * Fires on the 15-min cadence: pull recent channel messages, summarize via
   * OpenAI, append the update, post it, and reschedule — UNLESS resolved, in
   * which case the loop stops (no further alarm is set).
   */
  async alarm(): Promise<void> {
    const status = await this.state.storage.get<IncidentStatus>(KEY.status);
    if (status === "resolved") {
      // Terminal: do not reschedule.
      return;
    }

    const incidentId = await this.state.storage.get<string>(KEY.incidentId);
    const channelId = await this.state.storage.get<string>(KEY.channelId);
    const incidentName =
      (await this.state.storage.get<string>(KEY.incidentName)) ?? "Incident";
    if (!incidentId || !channelId) {
      // Not fully declared; nothing to do and nothing to reschedule.
      return;
    }

    // D1 is the source of truth: an incident resolved outside this DO stops the loop too.
    const row = await new D1Db(this.env.DB).get<{ status: IncidentStatus }>(
      "SELECT status FROM incidents WHERE id = ?",
      [incidentId],
    );
    if (!row) {
      // The incident is gone from D1 (a purged drill): nothing left to update,
      // so the loop ends here instead of polling an archived channel forever (#346).
      console.log("alarm: incident row gone, stopping loop", incidentId);
      return;
    }
    if (row.status === "resolved") {
      await this.state.storage.put(KEY.status, "resolved");
      return;
    }

    const slack = this.buildSlack();
    let messages: SlackMessage[];
    try {
      messages = await slack.history(channelId);
    } catch (e) {
      // A Slack error (e.g. `ratelimited`) must not kill the loop: a throwing
      // alarm is retried a few times, then dropped for good (#346). Skip this
      // tick and try again on the next one.
      console.error("alarm: channel history failed", incidentId, e instanceof Error ? e.message : e);
      await this.rearm();
      return;
    }

    // Only summarize/post when there is genuinely new activity (not our own
    // posts), but always keep the loop alive so a quiet channel resumes
    // updates once it speaks.
    const fresh = await this.freshMessages(messages);
    if (fresh.length > 0) {
      // Counted for usage reporting only (#176); never skips a tick.
      if (!overrides.summarizer && !isBypass(this.env)) await recordAiCall(this.env);
      const summarizer = this.buildSummarizer();
      let body: string | null = null;
      try {
        body = await summarizer.summarize(incidentName, messages);
      } catch (e) {
        // A model error must not kill the loop (a throwing alarm is retried a
        // few times, then dropped for good). Skip this tick and try again next.
        console.error("auto-summary failed", incidentId, e instanceof Error ? e.message : e);
      }
      if (body !== null) {
        const summary = body;
        // Keep the current status: an auto-summary is not a mitigation signal.
        // Re-read it under the resolve lock, since the model call takes seconds
        // and a resolve may have landed meanwhile (#193).
        const stop = await this.exclusive(async () => {
          if (await this.isResolved()) return true;
          // Nothing new compared with the summary already on the card: skip the
          // post, but mark the messages covered so the next tick isn't set off
          // by the same activity (#219).
          const prev = await new D1Db(this.env.DB)
            .get<{ current_summary: string | null }>("SELECT current_summary FROM incidents WHERE id = ?", [incidentId])
            .catch(() => undefined);
          if (isRepeatSummary(prev?.current_summary, summary)) {
            await this.markSummarized(messages);
            return false;
          }
          const now = await this.currentStatus(incidentId);
          await this.buildSink().appendIncidentUpdate(incidentId, summary, now);
          const postedTs = await this.postCurrentSummary(slack, incidentId, channelId, summary);
          await auditSystem(this.env, "alarm", "incident.summary.auto", { type: "incident", id: incidentId }, {
            status: now,
          });
          await this.state.storage.put(KEY.status, now);
          await this.markSummarized(messages, postedTs);
          return false;
        });
        // Resolved while we were summarizing: the loop ends here.
        if (stop) return;
      }
    }

    // Reschedule while the incident remains open.
    await this.rearm();
  }

  /** Arm the next tick of the progress-update loop. */
  private async rearm(): Promise<void> {
    await this.state.storage.setAlarm(Date.now() + scaledDurationMs(this.env, ALARM_INTERVAL_MS));
  }

  /**
   * The incident's status as D1 (the source of truth) has it. Status can change
   * outside this DO (web UI, MCP, severity/joint-resolve services), so the DO's
   * own copy may be stale.
   */
  private async currentStatus(incidentId: string): Promise<IncidentStatus> {
    const row = await new D1Db(this.env.DB).get<{ status: IncidentStatus }>(
      "SELECT status FROM incidents WHERE id = ?",
      [incidentId],
    );
    return row?.status ?? (await this.state.storage.get<IncidentStatus>(KEY.status)) ?? "investigating";
  }

  private async requireIncidentId(): Promise<string> {
    const id = await this.state.storage.get<string>(KEY.incidentId);
    if (!id) throw new Error("incident not declared");
    return id;
  }
}

/** Slack channel names: lowercase, no dots. */
function channelName(incidentId: string, drill = false): string {
  // incidentId is like "INC-42"; lowercase and strip a leading inc[_-] so we
  // get "inc-42" (not "inc-inc-42"), then sanitise to Slack's charset.
  const bare = incidentId.replace(/^inc[_-]/i, "");
  // A drill's channel says so in its name ("inc-42-drill"), so nobody mistakes it for the real thing (#317).
  return `inc-${bare.replace(/[^a-z0-9-]/gi, "-").toLowerCase()}`.slice(0, 74) + (drill ? "-drill" : "");
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
