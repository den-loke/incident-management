/// <reference types="@cloudflare/workers-types" />
import { channelName, nextChannelName } from "./incidents/channelName";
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
import { neutralizeBroadcasts } from "./slack/escape";
import { isRepeatSummary } from "./incidents/summaryDedupe";
import { isDrillName } from "./incidents/drills";
import { NO_CHANNEL } from "./incidents/noChannel";
import { useFakeIntegrations } from "./clients/deps";

/** Progress-update cadence. See docs/ARCHITECTURE.md §2. */
export const ALARM_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Local no-Slack dev: when fake integrations are on (src/clients/deps.ts:
 * FAKE_INTEGRATIONS, default AUTH_MODE=bypass) the DO uses process-wide fake
 * Slack/OpenAI clients (singletons, so channel state persists across the DO's
 * requests within the isolate) instead of calling out. The status sink stays
 * REAL so the internal status page is written to the local D1.
 * See docs/ARCHITECTURE.md §4 (local dev) and the scripts/fake-incident harness.
 */
function isBypass(env: Env): boolean {
  return useFakeIntegrations(env);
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
  coveredAt: "coveredAt", // updates saved up to here (ISO) are in the last summary, or predate the loop
  ownUpdateId: "ownUpdateId", // the update row holding our last summary, so it is never news to us
  botUser: "botUser", // our bot's Slack user id, learned from our own post in history
} as const;

interface DeclareCommand {
  cmd: "declare";
  name: string;
  body?: string;
  id?: string;
  severity?: IncidentSeverity;
  routingPath?: RoutingPath;
  /** CHANNEL_NAME_PATTERN from the Worker that declared it (#618). */
  channelNamePattern?: string;
  /** A practice run, flagged in the insert so it never counts as real (#685). */
  drill?: boolean;
}
/** Create the channel of an open incident that was declared without one (#685). */
interface EnsureChannelCommand {
  cmd: "ensureChannel";
  channelNamePattern?: string;
}
/** A declared incident; channelId is null when Slack couldn't create the channel. */
export interface ChannelResult {
  incidentId: string;
  channelId: string | null;
  slackError?: string;
}
interface PostUpdateCommand {
  cmd: "postUpdate";
  body: string;
  status?: IncidentStatus;
  /** Refuse (no timeline, Slack or status change) if the incident is resolved. */
  requireOpen?: boolean;
  /** What to post in the channel instead of the raw body (e.g. a status-change notice). */
  announce?: string;
  /**
   * A status-change notice to build inside the exclusive section, from the
   * status read there, so simultaneous changes each announce the status the
   * previous one left (#636). Wins over `announce`.
   */
  statusNotice?: { by?: string; note?: string; soakMs?: number };
}
interface ResolveCommand {
  cmd: "resolve";
  body?: string;
  /** A force close (#557): its own channel wording, and nothing proposed to Statuspage. */
  forced?: boolean;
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
  | EnsureChannelCommand
  | PostUpdateCommand
  | ResolveCommand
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
    const { currentSummaryBlock } = await import("./incidents/dashboard");
    const ts = await slack.postBlocks(channelId, `:memo: Current summary: ${text}`, [currentSummaryBlock(text)]);
    await recordIncidentMessage(this.transcriptDb(), incidentId, { kind: "bot", text });
    await this.mirrorSummary(incidentId, text);
    return ts;
  }

  /** Show a summary that was just posted on the pinned card too. */
  private async mirrorSummary(incidentId: string, summary: string): Promise<void> {
    try {
      const { setCurrentSummary } = await import("./incidents/store");
      const { refreshDashboard } = await import("./incidents/dashboard");
      await setCurrentSummary(this.env, incidentId, neutralizeBroadcasts(summary));
      await refreshDashboard(this.env, incidentId);
    } catch {
      /* non-fatal: the card is a mirror; the summary is already posted */
    }
  }

  /**
   * Remember what a summary covered, so the next tick only reacts to activity
   * that came after it, and never to our own posts (which would make every
   * summary trigger the next one).
   */
  private async markSummarized(
    messages: SlackMessage[],
    coveredAt: string,
    posted?: { ts: string; updateId: string },
  ): Promise<void> {
    const newest = Math.max(Number(posted?.ts) || 0, ...messages.map((m) => Number(m.ts) || 0));
    await this.state.storage.put(KEY.lastSeenTs, String(newest));
    await this.state.storage.put(KEY.coveredAt, coveredAt);
    if (posted) await this.state.storage.put({ [KEY.lastPostedTs]: posted.ts, [KEY.ownUpdateId]: posted.updateId });
  }

  /**
   * Whether an update or status change was posted since the last summary
   * (#608). Commands, the web and agents all post through our bot, so
   * freshMessages can't see them; the timeline rows can. Event lines and
   * automatic summaries have their own `kind` and don't count.
   */
  private async hasFreshUpdate(incidentId: string): Promise<boolean> {
    const db = new D1Db(this.env.DB);
    let since = await this.state.storage.get<string>(KEY.coveredAt);
    if (!since) {
      // Declared before coveredAt existed: go by the summary on the card, if any.
      const row = await db.get<{ at: string | null }>("SELECT current_summary_at AS at FROM incidents WHERE id = ?", [incidentId]);
      if (!row?.at) return false;
      since = row.at;
    }
    const own = (await this.state.storage.get<string>(KEY.ownUpdateId)) ?? "";
    const fresh = await db.get<{ id: string }>(
      "SELECT id FROM incident_updates WHERE incident_id = ? AND kind = 'update' AND created_at > ? AND id != ? LIMIT 1",
      [incidentId, since, own],
    );
    return !!fresh;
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
        // Exclusive, so a repeat declare's ensureChannel waits for this channel
        // instead of creating a second one.
        return json(await this.exclusive(() => this.declare(command)));
      case "ensureChannel":
        return json(await this.exclusive(() => this.ensureChannel(command.channelNamePattern)));
      case "postUpdate": {
        if (!command.requireOpen) return json(await this.postUpdate(command.body, command.status, command.announce));
        // Open-only check and the write run as one exclusive section, and resolve
        // is exclusive too, so a resolve can never land between check and write.
        const { body, status, statusNotice } = command;
        let { announce } = command;
        return json(
          await this.exclusive(async () => {
            if (await this.isResolved()) return { ok: false as const, reason: "resolved" as const };
            let prevStatus: IncidentStatus | undefined;
            if (status && statusNotice) {
              const id = await this.state.storage.get<string>(KEY.incidentId);
              const row = id
                ? await new D1Db(this.env.DB)
                    .get<{ status: IncidentStatus }>("SELECT status FROM incidents WHERE id = ?", [id])
                    .catch(() => undefined)
                : undefined;
              prevStatus = row?.status;
              const { statusChangeNotice } = await import("./incidents/commands");
              announce = statusChangeNotice(prevStatus, status, statusNotice.by, statusNotice.note, statusNotice.soakMs);
            }
            const out = await this.postUpdate(body, status, announce);
            return prevStatus ? { ...out, prevStatus } : out;
          }),
        );
      }
      case "resolve": {
        const { body, forced } = command;
        return json(await this.exclusive(() => this.resolve(body, forced === true)));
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
   * The incident stands even when Slack can't create the channel (#685).
   */
  private async declare(cmd: DeclareCommand): Promise<ChannelResult> {
    const existing = await this.state.storage.get<string>(KEY.incidentId);
    if (existing) {
      // Idempotent: a DO only ever declares once.
      return { incidentId: existing, channelId: await this.channelId() };
    }

    const sink = this.buildSink();
    const slack = this.buildSlack();

    const incident = await sink.openIncident({
      id: cmd.id,
      name: cmd.name,
      body: cmd.body,
      severity: cmd.severity,
      routingPath: cmd.routingPath,
      drill: cmd.drill === true || isDrillName(cmd.name),
    });
    // Before the channel exists: updates, resolve and force close must work
    // even if Slack never creates it (#685).
    await this.state.storage.put({
      [KEY.incidentId]: incident.id,
      [KEY.incidentName]: incident.name,
      [KEY.status]: incident.status,
      [KEY.lastMessageCount]: 0,
      [KEY.coveredAt]: new Date().toISOString(), // the opening update isn't news
    });

    const res = await this.openChannel(slack, incident, cmd.channelNamePattern);
    if (res.channelId && cmd.body) {
      try {
        await this.postAndRecord(slack, incident.id, res.channelId, `:rotating_light: ${cmd.body}`);
      } catch (e) {
        // The description is on the timeline already; the declare stands.
        console.error(`[incident] ${incident.id}: opening post failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return res;
  }

  /** Create the incident's channel, remember it and start the progress-update loop. Never throws for a Slack failure. */
  private async openChannel(
    slack: SlackClient,
    incident: { id: string; name: string; created_at: string },
    pattern?: string,
  ): Promise<ChannelResult> {
    let channelId: string;
    try {
      channelId = await createIncidentChannel(slack, channelName({ CHANNEL_NAME_PATTERN: pattern ?? this.env.CHANNEL_NAME_PATTERN }, incident.id, incident.created_at, isDrillName(incident.name)));
    } catch (e) {
      const slackError = e instanceof Error ? e.message : String(e);
      console.error(`[incident] ${incident.id}: declared, but its channel couldn't be created: ${slackError}`);
      return { incidentId: incident.id, channelId: null, slackError };
    }
    await this.state.storage.put(KEY.channelId, channelId);
    await this.rearm();
    return { incidentId: incident.id, channelId };
  }

  /**
   * The channel of an incident that is already declared, created now if Slack
   * couldn't at the time (#685). `created` is set only for the caller that made
   * it. Null when this DO never declared, or the incident is closed or gone.
   */
  private async ensureChannel(pattern?: string): Promise<(ChannelResult & { created?: boolean }) | null> {
    const incidentId = await this.state.storage.get<string>(KEY.incidentId);
    if (!incidentId) return null;
    const channelId = await this.channelId();
    if (channelId) return { incidentId, channelId };
    const row = await new D1Db(this.env.DB).get<{ id: string; name: string; created_at: string; status: string }>(
      "SELECT id, name, created_at, status FROM incidents WHERE id = ?",
      [incidentId],
    );
    if (!row || row.status === "resolved") return null;
    const res = await this.openChannel(this.buildSlack(), row, pattern);
    return res.channelId ? { ...res, created: true } : res;
  }

  /** The incident's Slack channel, or null while it has none (#685). */
  private async channelId(): Promise<string | null> {
    return (await this.state.storage.get<string>(KEY.channelId)) ?? null;
  }

  /** Append an explicit update, persist it, and post it to the channel. */
  private async postUpdate(
    body: string,
    status?: IncidentStatus,
    announce?: string,
  ): Promise<{ ok: true; slackError?: string }> {
    const incidentId = await this.requireIncidentId();
    const channelId = await this.channelId();
    const nextStatus =
      status ??
      (await this.state.storage.get<IncidentStatus>(KEY.status)) ??
      "monitoring";

    const sink = this.buildSink();
    await sink.appendIncidentUpdate(incidentId, body, nextStatus);
    await this.state.storage.put(KEY.status, nextStatus);
    if (!channelId) return { ok: true, slackError: NO_CHANNEL };

    // The update is saved above. If the channel post fails (someone archived
    // the channel, Slack is down), say so instead of throwing: a thrown error
    // here reached the web as a 500 for an update that had been applied, and a
    // retry posted it twice (#452).
    const slack = this.buildSlack();
    try {
      await this.postAndRecord(slack, incidentId, channelId, announce ?? body);
    } catch (e) {
      const slackError = e instanceof Error ? e.message : String(e);
      console.error(`[incident] ${incidentId}: update saved but the channel post failed: ${slackError}`);
      return { ok: true, slackError };
    }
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
  private async resolve(body?: string, forced = false): Promise<{ ok: true; already?: true; slackError?: string }> {
    // Idempotent: a second resolve (a duplicate confirm, a retry) must not post
    // "Incident resolved" again or add another Resolved timeline entry.
    if (await this.isResolved()) return { ok: true, already: true };
    const incidentId = await this.requireIncidentId();
    const channelId = await this.channelId();

    const sink = this.buildSink();
    await sink.appendIncidentUpdate(
      incidentId,
      body ?? "Incident resolved.",
      "resolved",
    );
    await this.state.storage.put(KEY.status, "resolved");
    // No channel means no post, and no alarm loop was ever started (#685).
    if (!channelId) return { ok: true, slackError: NO_CHANNEL };

    // The incident is resolved above. If the channel post fails (the channel was
    // archived, Slack is down) do not throw: a throw reached the web as a 500 for
    // a resolve that had worked, and skipped stopping the alarm loop (#635).
    const slack = this.buildSlack();
    let slackError: string | undefined;
    try {
      if (forced) {
        // A force close (#557) says so, and never goes to Statuspage: it was not a real incident.
        await this.postAndRecord(slack, incidentId, channelId, `:no_entry_sign: ${body ?? "This incident was force closed."}`);
      } else {
        await this.postAndRecord(slack, incidentId, channelId, body ? `:white_check_mark: *Incident resolved.* ${body}` : ":white_check_mark: *Incident resolved.*");
        await this.proposeStatuspage(slack, incidentId, body ?? "This incident has been resolved.", "resolved");
      }
    } catch (e) {
      slackError = e instanceof Error ? e.message : String(e);
      console.error(`[incident] ${incidentId}: resolved, but the channel post failed: ${slackError}`);
    }

    // Stop the loop: cancel any pending alarm so alarm() never reschedules.
    await this.state.storage.deleteAlarm();

    return slackError ? { ok: true, slackError } : { ok: true };
  }

  /**
   * On-demand summary (conversational "@bot summarize"/"update please"): pull
   * recent channel messages, summarize, append as an update, and post it now —
   * independent of the 15-min alarm cadence. Always posts (unlike the alarm,
   * which only posts on new activity).
   */
  private async summarizeNow(): Promise<{ ok: true }> {
    const incidentId = await this.requireIncidentId();
    const channelId = await this.channelId();
    // Nothing to read or post to (#685).
    if (!channelId) return { ok: true };
    const incidentName =
      (await this.state.storage.get<string>(KEY.incidentName)) ?? "Incident";

    // A resolved incident is closed: a late summary must not append an update,
    // which would restamp resolved_at/closed_at and skew MTTR (#156).
    const status = await this.currentStatus(incidentId);
    if (status === "resolved") return { ok: true };

    const slack = this.buildSlack();
    const coveredAt = new Date().toISOString();
    const messages = await slack.history(channelId);
    const body = await this.buildSummarizer().summarize(incidentName, messages);

    // A summary reports progress; it never changes the lifecycle status. The
    // model call takes seconds, so re-read the status under the resolve lock:
    // a resolve that landed meanwhile must not be overwritten (#193).
    await this.exclusive(async () => {
      if (await this.isResolved()) return;
      const now = await this.currentStatus(incidentId);
      const update = await this.buildSink().appendIncidentUpdate(incidentId, body, now);
      await this.state.storage.put(KEY.status, now);
      const postedTs = await this.postAndRecord(slack, incidentId, channelId, body);
      // The loop now counts everything so far as covered, so the card must show it (#608).
      await this.mirrorSummary(incidentId, body);
      await this.markSummarized(messages, coveredAt, { ts: postedTs, updateId: update.id });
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
    // Read before the history, so an update landing meanwhile stays fresh for the next tick.
    const coveredAt = new Date().toISOString();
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

    // Only summarize/post when there is genuinely new activity (a person in the
    // channel, or an update or status change; not our own posts), but always
    // keep the loop alive so a quiet channel resumes updates once it speaks.
    // A failed read counts as nothing new: it must not end the loop either.
    const fresh =
      (await this.freshMessages(messages)).length > 0 || (await this.hasFreshUpdate(incidentId).catch(() => false));
    if (fresh) {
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
            await this.markSummarized(messages, coveredAt);
            return false;
          }
          const now = await this.currentStatus(incidentId);
          const update = await this.buildSink().appendIncidentUpdate(incidentId, summary, now);
          // An automatic summary isn't an update from a person (#616).
          const { markAutoSummary } = await import("./incidents/store");
          await markAutoSummary(this.env, update.id).catch(() => {});
          const postedTs = await this.postCurrentSummary(slack, incidentId, channelId, summary);
          await auditSystem(this.env, "alarm", "incident.summary.auto", { type: "incident", id: incidentId }, {
            status: now,
          });
          await this.state.storage.put(KEY.status, now);
          await this.markSummarized(messages, coveredAt, { ts: postedTs, updateId: update.id });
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

/**
 * Create the incident channel (#618). A pattern without {number} can repeat a
 * name, so a taken name gets "-2", "-3"… (up to 20 tries).
 */
async function createIncidentChannel(slack: SlackClient, name: string): Promise<string> {
  let attempt = 1;
  let candidate = name;
  for (;;) {
    try {
      return await slack.createChannel(candidate);
    } catch (e) {
      if (!String(e).includes("name_taken") || attempt >= 20) throw e;
      attempt += 1;
      candidate = nextChannelName(name, attempt - 1);
    }
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
