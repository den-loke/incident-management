/// <reference types="@cloudflare/workers-types" />
// Emoji accept/reject on app suggestions. See ROADMAP.md.
//
// When the bot posts a suggestion (confirm-resolve, publish-postmortem, ...) it
// records the message via recordSuggestion(). A reaction_added ✅/❌ on that exact
// (channel, ts) is resolved here and dispatched to the matching action. The
// prompts posted with buttons (confirm-resolve, post-mortem publish, Statuspage;
// payload ui = "buttons") ignore reactions, but tell the reactor privately (once)
// which button to click; only prompts from before the buttons still take ✅/❌.
// Reactions
// on any message NOT tracked in incident_suggestions are ignored — this is
// deliberately not "pin/act on any message".

import type { Env } from "../env";
import { auditSlack } from "../audit/log";
import { D1Db } from "../status/d1";
import { cancelResolveRequest, confirmResolve } from "./jointResolve";
import { EMPTY_POSTMORTEM_MESSAGE, PostmortemStore, isEmptyPostmortem } from "../postmortem/store";

// The emoji names Slack sends in reaction_added (no colons).
export const ACCEPT_EMOJI = new Set(["white_check_mark", "heavy_check_mark", "+1"]);
export const REJECT_EMOJI = new Set(["x", "negative_squared_cross_mark", "-1"]);

export type SuggestionKind = "confirm_resolve" | "publish_postmortem" | "statuspage_update";

export interface Suggestion {
  id: string;
  incident_id: string;
  channel: string;
  ts: string;
  kind: SuggestionKind;
  payload: string | null;
  status: "pending" | "accepted" | "rejected";
  decided_by: string | null;
}

function uid(): string {
  return `sug_${crypto.randomUUID()}`;
}
function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Persist a suggestion the bot just posted, so a later reaction on (channel, ts)
 * can be dispatched. Idempotent on (channel, ts) via the unique index.
 */
export async function recordSuggestion(
  env: Env,
  args: {
    incidentId: string;
    channel: string;
    ts: string;
    kind: SuggestionKind;
    payload?: unknown;
  },
): Promise<void> {
  const db = new D1Db(env.DB);
  await db.run(
    `INSERT OR IGNORE INTO incident_suggestions
       (id, incident_id, channel, ts, kind, payload, status)
     VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
    [
      uid(),
      args.incidentId,
      args.channel,
      args.ts,
      args.kind,
      args.payload != null ? JSON.stringify(args.payload) : null,
    ],
  );
}

function parsePayload(raw: string | null): { requestedBy?: string; ui?: string } | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as { requestedBy?: string; ui?: string };
  } catch {
    return null;
  }
}

/** A prompt posted with buttons: decided by clicks only, never by reactions. */
function isButtonPrompt(sug: Suggestion): boolean {
  return parsePayload(sug.payload)?.ui === "buttons";
}

async function findPending(
  db: D1Db,
  channel: string,
  ts: string,
): Promise<Suggestion | null> {
  return db.get<Suggestion>(
    "SELECT * FROM incident_suggestions WHERE channel = ? AND ts = ? AND status = 'pending'",
    [channel, ts],
  );
}

export type ReactionOutcome =
  | { result: "accepted"; kind: SuggestionKind }
  | { result: "rejected"; kind: SuggestionKind }
  | { result: "ignored"; reason: "not_a_suggestion" | "already_decided" | "unknown_emoji" | "self_reaction" | "buttons_only" | "empty_postmortem" };

/**
 * Handle a reaction_added on a message. Only acts when (channel, ts) is a pending
 * tracked suggestion AND the emoji is a known accept/reject. First reaction wins.
 */
export async function applyReaction(
  env: Env,
  channel: string,
  ts: string,
  emoji: string,
  userId: string,
): Promise<ReactionOutcome> {
  const accept = ACCEPT_EMOJI.has(emoji);
  const reject = REJECT_EMOJI.has(emoji);
  if (!accept && !reject) return { result: "ignored", reason: "unknown_emoji" };

  const db = new D1Db(env.DB);
  const sug = await findPending(db, channel, ts);
  if (!sug) {
    // A button prompt that was already decided (or superseded): say so once,
    // rather than leaving the reactor thinking their ✅ did something.
    const done = await db.get<Suggestion>(
      "SELECT * FROM incident_suggestions WHERE channel = ? AND ts = ? AND status != 'pending'",
      [channel, ts],
    );
    if (done && isButtonPrompt(done)) {
      await sendReactionHint(env, done, userId, ALREADY_HANDLED_HINT);
      return { result: "ignored", reason: "already_decided" };
    }
    return { result: "ignored", reason: "not_a_suggestion" };
  }
  // Button prompts ignore ✅/❌ reactions (#350): nothing is decided, but the
  // reactor is told, privately and once per prompt, which button to click.
  if (isButtonPrompt(sug)) {
    await sendReactionHint(env, sug, userId, buttonHint(sug, userId));
    return { result: "ignored", reason: "buttons_only" };
  }

  // The requester's own ✅ on a confirm-resolve must not consume the
  // suggestion: confirmResolve would refuse it (two-person rule), and the
  // suggestion would then be "decided" so the real confirmer's ✅ did nothing.
  if (accept && sug.kind === "confirm_resolve") {
    const requestedBy = parsePayload(sug.payload)?.requestedBy;
    if (requestedBy && requestedBy.replace(/^web:/, "") === userId) {
      const { explainConfirmRefusal } = await import("./jointResolve");
      await explainConfirmRefusal(env, channel, userId, { ok: false, reason: "same_person" });
      return { result: "ignored", reason: "self_reaction" };
    }
  }

  return decide(env, sug, accept, userId, "reaction");
}

export const ALREADY_HANDLED_HINT =
  "That prompt has already been handled, so reactions on it don't do anything.";

/** The private line for someone who reacted ✅/❌ to a button-only prompt. */
export function buttonHint(sug: Pick<Suggestion, "kind" | "payload">, userId: string): string {
  switch (sug.kind) {
    case "confirm_resolve": {
      const requestedBy = parsePayload(sug.payload)?.requestedBy;
      if (requestedBy && requestedBy.replace(/^web:/, "") === userId) {
        return "A different person has to confirm your resolve request. Ask someone to click *Confirm resolve*.";
      }
      return "Reactions don't confirm anything. Click *Confirm resolve* (or *Cancel*) on the request.";
    }
    case "publish_postmortem":
      return "Reactions don't publish anything. Click *Publish* (or *Keep as draft*) on the post-mortem prompt.";
    case "statuspage_update":
      return "Reactions don't publish anything. Click *Publish to Statuspage* (or *Skip*) on the prompt.";
  }
}

/**
 * Post `text` to `userId` only (chat.postEphemeral), at most once per person per
 * prompt message. The row is claimed before posting, so toggling a reaction on
 * and off (or a retried event) sends one hint. Best-effort: a Slack failure is
 * swallowed and not retried.
 */
async function sendReactionHint(env: Env, sug: Suggestion, userId: string, text: string): Promise<void> {
  const claimed = await env.DB.prepare(
    "INSERT OR IGNORE INTO incident_suggestion_hints (incident_id, channel, ts, slack_user_id, sent_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(sug.incident_id, sug.channel, sug.ts, userId, nowIso()).run();
  if (!claimed.meta.changes) return;
  const { postReactionHint } = await import("./jointResolve");
  await postReactionHint(env, sug.channel, userId, text);
}

/** Claim a pending suggestion for one decision and dispatch it. First wins. */
async function decide(
  env: Env,
  sug: Suggestion,
  accept: boolean,
  userId: string,
  via: "reaction" | "button",
): Promise<ReactionOutcome> {
  const db = new D1Db(env.DB);
  // An empty post-mortem isn't published (#725). Checked before the claim, so
  // the prompt stays open and Publish works once someone has written it up.
  if (accept && sug.kind === "publish_postmortem") {
    const pm = await new PostmortemStore(db).get(sug.incident_id);
    if (pm && pm.status !== "published" && isEmptyPostmortem(pm)) {
      const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
      const link = base ? ` <${base}/incidents/${sug.incident_id}|Edit it on the web>.` : "";
      const { postReactionHint } = await import("./jointResolve");
      await postReactionHint(env, sug.channel, userId, `${EMPTY_POSTMORTEM_MESSAGE}${link}`);
      return { result: "ignored", reason: "empty_postmortem" };
    }
  }
  // Atomically claim the decision: first accept/reject wins. The WHERE status =
  // 'pending' guard means a racing second decision updates zero rows.
  const decision = accept ? "accepted" : "rejected";
  await db.run(
    "UPDATE incident_suggestions SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
    [decision, userId, nowIso(), sug.id],
  );
  const claimed = await db.get<{ status: string; decided_by: string }>(
    "SELECT status, decided_by FROM incident_suggestions WHERE id = ?",
    [sug.id],
  );
  // Someone else won the race between our read and update.
  if (!claimed || claimed.decided_by !== userId || claimed.status !== decision) {
    return { result: "ignored", reason: "already_decided" };
  }

  await auditSlack(env, userId, accept ? "suggestion.accept" : "suggestion.reject", { type: "incident", id: sug.incident_id }, {
    kind: sug.kind,
    via,
  });
  if (accept) {
    await dispatchAccept(env, sug, userId);
    return { result: "accepted", kind: sug.kind };
  }
  await dispatchReject(env, sug, userId);
  return { result: "rejected", kind: sug.kind };
}

/**
 * A click on a suggestion prompt's accept/reject button (post-mortem Publish /
 * Keep as draft, Statuspage Publish / Skip). Acts only on a pending suggestion
 * of `kind` at (channel, ts). When it was already decided (double click,
 * superseded, or decided on the web) the message is re-settled so no live
 * buttons linger.
 */
export async function applySuggestionButton(
  env: Env,
  channel: string,
  ts: string,
  kind: "publish_postmortem" | "statuspage_update",
  accept: boolean,
  userId: string,
): Promise<ReactionOutcome> {
  const db = new D1Db(env.DB);
  const sug = await findPending(db, channel, ts);
  if (sug && sug.kind === kind) return decide(env, sug, accept, userId, "button");

  const done = await db.get<Suggestion>(
    "SELECT * FROM incident_suggestions WHERE channel = ? AND ts = ? AND kind = ?",
    [channel, ts, kind],
  );
  if (!done) return { result: "ignored", reason: "not_a_suggestion" };
  const by = done.decided_by ?? userId;
  if (kind === "publish_postmortem") {
    const pm = await new PostmortemStore(db).get(done.incident_id);
    await settlePublishPrompt(env, done, pm?.status === "published" ? "already_published" : "kept_draft", by);
  } else {
    const outcome = done.decided_by === "system:superseded" ? "superseded" : done.status === "accepted" ? "approved" : "skipped";
    await settleStatuspage(env, done, outcome, by);
  }
  return { result: "ignored", reason: "already_decided" };
}

/** Back-compat name for the post-mortem prompt's buttons. */
export function applyPublishButton(env: Env, channel: string, ts: string, publish: boolean, userId: string) {
  return applySuggestionButton(env, channel, ts, "publish_postmortem", publish, userId);
}

async function settleStatuspage(
  env: Env,
  sug: Suggestion,
  outcome: "approved" | "skipped" | "superseded",
  userId: string,
): Promise<void> {
  try {
    const { settleStatuspagePrompt } = await import("../status/statuspageGate");
    const { buildDeclareSlack } = await import("./commands");
    let payload = {};
    try {
      payload = sug.payload ? JSON.parse(sug.payload) : {};
    } catch {
      /* keep empty */
    }
    await settleStatuspagePrompt(
      await buildDeclareSlack(env),
      { channel: sug.channel, ts: sug.ts },
      payload,
      outcome,
      userId,
      { clearSeededReactions: !isButtonPrompt(sug) },
    );
  } catch {
    /* non-fatal */
  }
}

async function dispatchAccept(env: Env, sug: Suggestion, userId: string): Promise<void> {
  switch (sug.kind) {
    case "confirm_resolve": {
      // Reactor confirms the joint sign-off. confirmResolve enforces
      // confirmer != requester itself, so a self-confirm is rejected there.
      await confirmResolve(env, sug.incident_id, userId, { cardTs: sug.ts });
      break;
    }
    case "publish_postmortem": {
      const store = new PostmortemStore(new D1Db(env.DB));
      const pm = await store.get(sug.incident_id);
      // Already published (e.g. from the web UI): nothing to do, and don't
      // bump published_at or re-export action items.
      if (!pm) break;
      if (pm.status === "published") {
        await settlePublishPrompt(env, sug, "already_published", userId);
        break;
      }
      await store.publish(sug.incident_id);
      // Tell the channel it went out (#189).
      await settlePublishPrompt(env, sug, "published", userId);
      // Same follow-on as the web publish route: export action items to Jira
      // (best-effort; a no-op when Jira is unconfigured).
      try {
        const { exportActionItemsToJira } = await import("../postmortem/jiraExport");
        await exportActionItemsToJira(env, sug.incident_id);
      } catch {
        /* non-fatal */
      }
      break;
    }
    case "statuspage_update": {
      // The outbound-to-customers 👍 gate (invariant 6): publish the approved text.
      let payload: { body?: string; status?: string } = {};
      try {
        payload = sug.payload ? JSON.parse(sug.payload) : {};
      } catch {
        /* malformed payload: nothing to publish */
      }
      const { isIncidentStatus } = await import("../status/types");
      if (!payload.body || !isIncidentStatus(payload.status)) break;
      // The prompt says who approved it and loses its buttons; the publish
      // result follows as its own message.
      await settleStatuspage(env, sug, "approved", userId);
      const { publishStatuspageUpdate } = await import("../status/statuspageGate");
      const { buildDeclareSlack } = await import("./commands");
      const out = await publishStatuspageUpdate(
        env,
        await buildDeclareSlack(env),
        sug.incident_id,
        { body: payload.body, status: payload.status },
        userId,
        { channel: sug.channel, ts: sug.ts },
      );
      await auditSlack(env, userId, "statuspage.publish", { type: "incident", id: sug.incident_id }, {
        status: payload.status,
        ok: out.ok,
      });
      break;
    }
  }
}

async function dispatchReject(env: Env, sug: Suggestion, userId: string): Promise<void> {
  // Rejection is recorded on the suggestion row (status='rejected'). A rejected
  // resolve request is cancelled outright, so its Confirm button (or a web
  // confirm) can't resolve the incident later. Other producers keep their
  // default state (draft stays a draft, Statuspage text stays unpublished).
  if (sug.kind === "confirm_resolve") {
    await cancelResolveRequest(env, sug.incident_id, { by: userId }, { cardTs: sug.ts });
  }
  if (sug.kind === "publish_postmortem") {
    await settlePublishPrompt(env, sug, "kept_draft", userId);
  }
  if (sug.kind === "statuspage_update") {
    await settleStatuspage(env, sug, "skipped", userId);
  }
}

async function settlePublishPrompt(
  env: Env,
  sug: Suggestion,
  outcome: "published" | "already_published" | "kept_draft",
  userId: string,
): Promise<void> {
  try {
    const { settlePostmortemPrompt } = await import("../postmortem/suggest");
    const { buildDeclareSlack } = await import("./commands");
    await settlePostmortemPrompt(
      env,
      await buildDeclareSlack(env),
      { incidentId: sug.incident_id, channel: sug.channel, ts: sug.ts },
      outcome,
      userId,
      // Legacy ✅/❌ prompts carry the bot's seeded reactions; clear them.
      { clearSeededReactions: !isButtonPrompt(sug) },
    );
  } catch {
    /* non-fatal: the decision stands even if Slack can't be edited */
  }
}

/**
 * Close any pending suggestion of `kind` for an incident because the same
 * decision was made another way (button or web). A late ✅/❌ then does nothing.
 */
export async function closePendingSuggestions(
  env: Env,
  incidentId: string,
  kind: SuggestionKind,
  decision: "accepted" | "rejected",
  decidedBy: string,
): Promise<void> {
  const db = new D1Db(env.DB);
  const pending = await db.all<Suggestion>(
    "SELECT * FROM incident_suggestions WHERE incident_id = ? AND kind = ? AND status = 'pending'",
    [incidentId, kind],
  );
  await db.run(
    "UPDATE incident_suggestions SET status = ?, decided_by = ?, decided_at = ? WHERE incident_id = ? AND kind = ? AND status = 'pending'",
    [decision, decidedBy, nowIso(), incidentId, kind],
  );
  // A post-mortem published on the web: the Slack prompt says so too (#189).
  if (kind === "publish_postmortem") {
    for (const sug of pending) {
      await settlePublishPrompt(env, sug, decision === "accepted" ? "published" : "kept_draft", decidedBy);
    }
  }
}

/**
 * A post-mortem was just published on the web: make the incident channel say
 * so (#308). A pending "publish this draft?" prompt is closed and rewritten as
 * before. If the prompt had already been answered "Keep as draft", it would go
 * on saying the write-up is a draft, so the most recent one is marked accepted
 * and rewritten to "published by ... (web)". With no prompt at all (resolved
 * before prompts existed, or the post failed) a short note is posted instead.
 * Best-effort: the publish stands whatever Slack does.
 */
export async function announceWebPublish(env: Env, incidentId: string, decidedBy: string): Promise<void> {
  const db = new D1Db(env.DB);
  const hadPending = await db.get<{ id: string }>(
    "SELECT id FROM incident_suggestions WHERE incident_id = ? AND kind = 'publish_postmortem' AND status = 'pending' LIMIT 1",
    [incidentId],
  );
  await closePendingSuggestions(env, incidentId, "publish_postmortem", "accepted", decidedBy);
  if (hadPending) return;

  const last = await db.get<Suggestion>(
    "SELECT * FROM incident_suggestions WHERE incident_id = ? AND kind = 'publish_postmortem' ORDER BY created_at DESC, ts DESC LIMIT 1",
    [incidentId],
  );
  if (last) {
    await db.run(
      "UPDATE incident_suggestions SET status = 'accepted', decided_by = ?, decided_at = ? WHERE id = ?",
      [decidedBy, nowIso(), last.id],
    );
    await settlePublishPrompt(env, last, "published", decidedBy);
    return;
  }

  try {
    const ch = await db.get<{ channel: string | null }>(
      "SELECT channel FROM incident_channels WHERE incident_id = ?",
      [incidentId],
    );
    if (!ch?.channel) return;
    const { buildDeclareSlack } = await import("./commands");
    const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
    const who = decidedBy.startsWith("web:") ? `<@${decidedBy.slice(4)}> (web)` : `<@${decidedBy}>`;
    await (await buildDeclareSlack(env)).postMessage(
      ch.channel,
      `:white_check_mark: The post-mortem for *${incidentId}* was published by ${who}.${base ? ` <${base}/incidents/${incidentId}|Read it>.` : ""}`,
    );
  } catch {
    /* non-fatal */
  }
}
