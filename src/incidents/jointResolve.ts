/// <reference types="@cloudflare/workers-types" />
// Joint sign-off resolve. Resolving is a two-person handshake:
//   requestResolve  — records a pending request, posts a Confirm button to Slack
//   confirmResolve  — a DIFFERENT person confirms; performs the real resolve
// See ROADMAP.md. The actual resolve reuses resolveIncident (final update,
// status=resolved, alarm off, post-mortem auto-draft).

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { SlackClient } from "../clients/slack";
import { recordSuggestion } from "./suggestions";
import { resolveIncident } from "../incidents/commands";
import { neutralizeBroadcasts } from "../slack/escape";
import { isIncidentResolved } from "./openGuard";
import { setClientOverride, slackClientFor } from "../clients/deps";
import { visibleText } from "./visibleText";

export interface ResolutionRequest {
  incident_id: string;
  requested_by: string;
  requested_at: string;
  note: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
}

/** A recorded request, and whether its Confirm card made it to the channel (#580). */
export type ResolveRequestOutcome = ResolutionRequest & { card_posted: boolean };

/** After this long a claim to post the card belongs to a run that died. */
const CARD_CLAIM_STALE_SECONDS = 60;

export const CONFIRM_RESOLVE_ACTION = "confirm_resolve";
/** Cancel the pending request from its card (replaces the old ❌ reaction). */
export const CANCEL_RESOLVE_ACTION = "cancel_resolve";

export function __setJointResolveSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  setClientOverride("jointResolve", f);
}
function buildSlack(env: Env): SlackClient {
  return slackClientFor("jointResolve", env);
}

/** A force closed incident is over: nothing can be requested or confirmed on it (#720). */
async function isForceClosed(env: Env, incidentId: string): Promise<boolean> {
  const row = await new D1Db(env.DB).get<{ force_closed_at: string | null }>(
    "SELECT force_closed_at FROM incidents WHERE id = ?",
    [incidentId],
  );
  return !!row?.force_closed_at;
}

export async function getResolutionRequest(
  env: Env,
  incidentId: string,
): Promise<ResolutionRequest | null> {
  return new D1Db(env.DB).get<ResolutionRequest>(
    "SELECT * FROM incident_resolution_requests WHERE incident_id = ? AND confirmed_at IS NULL",
    [incidentId],
  );
}

/**
 * Record a resolve sign-off step on the incident timeline (incident_updates), so
 * the web page and the post-mortem show what Slack shows: who requested resolve,
 * a cancelled request and by whom, and who confirmed (#378). Written at the
 * incident's current status. Best-effort: never fails the sign-off itself.
 */
async function recordSignoffStep(env: Env, incidentId: string, body: string): Promise<void> {
  try {
    const inc = await new D1Db(env.DB).get<{ status: string }>("SELECT status FROM incidents WHERE id = ?", [incidentId]);
    if (!inc) return;
    await env.DB.prepare(
      "INSERT INTO incident_updates (id, incident_id, body, status, created_at, kind) VALUES (?, ?, ?, ?, ?, 'event')",
    )
      .bind(`iu_${crypto.randomUUID()}`, incidentId, body, inc.status, new Date().toISOString())
      .run();
  } catch {
    /* non-fatal */
  }
}

/**
 * The note as a Slack quote. Slack quotes and formats one line at a time, so
 * every line gets its own "> " (and strike mark, for a cancelled request) (#698).
 */
function quotedNote(note: string | null | undefined, mark = ""): string {
  if (!note) return "";
  return neutralizeBroadcasts(note)
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `\n> ${mark}${mark ? line.trim() : line}${mark}` : "\n>"))
    .join("");
}

export interface RoleHolders {
  engineering_lead?: string | null;
  customer_support_lead?: string | null;
}

/**
 * Who the card suggests as the confirmer (#760). The requester can't confirm
 * their own request, so never point at the role they hold; with no role
 * information the old wording is kept.
 */
export function confirmerHint(requestedBy: string, roles?: RoleHolders): string {
  const eng = roles?.engineering_lead ?? null;
  const cs = roles?.customer_support_lead ?? null;
  if (!roles) return "A different person (ideally the Customer Support Lead) should confirm.";
  if (cs === requestedBy) {
    return eng && eng !== requestedBy
      ? `A different person (ideally the Engineering Lead, ${mentionOf(eng)}) should confirm.`
      : "A different person should confirm.";
  }
  if (eng === requestedBy) {
    return cs ? `A different person (ideally the Customer Support Lead, ${mentionOf(cs)}) should confirm.` : "A different person should confirm.";
  }
  return "A different person (ideally the Customer Support Lead) should confirm.";
}

/** Build the Slack confirm-resolve button panel. */
export function confirmResolveBlocks(requestedBy: string, note?: string | null, roles?: RoleHolders): unknown[] {
  const detail = quotedNote(note);
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Resolve requested* by ${mentionOf(requestedBy)}.${detail}\n${confirmerHint(requestedBy, roles)}`,
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: "Confirm resolve" },
          action_id: CONFIRM_RESOLVE_ACTION,
          value: "confirm",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Cancel" },
          action_id: CANCEL_RESOLVE_ACTION,
          value: "cancel",
        },
      ],
    },
  ];
}

/**
 * Request resolution. Records the pending request (idempotent per incident) and
 * posts the Confirm button to the channel. Returns the request, or null when
 * the incident is already resolved (nothing is recorded or posted).
 * `card_posted` is false when the card couldn't be posted: the request stands
 * (the web can confirm it), and repeating it tries the card again (#580).
 */
export async function requestResolve(
  env: Env,
  incidentId: string,
  channelId: string,
  requestedBy: string,
  rawNote?: string | null,
): Promise<ResolveRequestOutcome | null> {
  if ((await isIncidentResolved(env, incidentId)) || (await isForceClosed(env, incidentId))) return null;
  // A note with nothing visible (spaces, zero-width characters) is no note, so
  // the sign-off step, the final Resolved entry, the Slack message and the
  // Statuspage proposal fall back to their defaults. Done here so every door
  // (web, slash command, button, @mention, practice API) gets the rule (#523).
  const note = visibleText(rawNote) || undefined;
  // Atomic: only a missing or already-confirmed row is (re)written. If a
  // pending request is there, nothing changes and we know a request is open, so
  // a double click cannot post a second card (#233).
  const inserted = await env.DB.prepare(
    `INSERT INTO incident_resolution_requests (incident_id, requested_by, note, card_claimed_at)
       SELECT ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE NOT EXISTS (SELECT 1 FROM incidents WHERE id = ? AND force_closed_at IS NOT NULL)
     ON CONFLICT(incident_id) DO UPDATE SET
       requested_by = excluded.requested_by,
       requested_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       note = excluded.note, card_claimed_at = excluded.card_claimed_at,
       confirmed_by = NULL, confirmed_at = NULL
     WHERE incident_resolution_requests.confirmed_at IS NOT NULL`,
  )
    .bind(incidentId, requestedBy, note ?? null, incidentId)
    .run();
  if (!inserted.meta?.changes) {
    // Force closed between the check above and the write (#720): nothing recorded.
    if (await isForceClosed(env, incidentId)) return null;
    const open = await getResolutionRequest(env, incidentId);
    // The same person repeating the same request (double click, retry): one card,
    // posted now if the first try never reached the channel (#580).
    if (open && open.requested_by === requestedBy && (open.note ?? null) === (note ?? null)) {
      const posted = (await claimMissingCard(env, open)) ? await postConfirmCard(env, channelId, open) : true;
      return { ...open, card_posted: posted };
    }
    // A different request replaces the open one. Close the old card so only one
    // live card is left, and it is the current request's.
    const replaced = await env.DB.prepare(
      `UPDATE incident_resolution_requests SET requested_by = ?, note = ?,
         requested_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), confirmed_by = NULL, confirmed_at = NULL,
         card_claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE incident_id = ? AND confirmed_at IS NULL AND requested_at = ?
         AND NOT EXISTS (SELECT 1 FROM incidents WHERE id = ? AND force_closed_at IS NOT NULL)`,
    )
      .bind(requestedBy, note ?? null, incidentId, open?.requested_at ?? "", incidentId)
      .run();
    if (!replaced.meta?.changes) {
      if (await isForceClosed(env, incidentId)) return null;
      const other = await getResolutionRequest(env, incidentId);
      return other && { ...other, card_posted: true };
    }
    if (open) await closeSupersededCard(env, incidentId, open);
  }
  const current = await getResolutionRequest(env, incidentId);
  await recordSignoffStep(
    env,
    incidentId,
    `Resolve requested by ${mentionOf(requestedBy)}${note ? `: ${note}` : "."}`,
  );
  const cardPosted = current ? await postConfirmCard(env, channelId, current) : true;
  // A soak-ended prompt is answered by the request: take its buttons off (#357).
  try {
    const { settleSoakPrompt } = await import("./soak");
    await settleSoakPrompt(env, incidentId, `Soak ended. Resolve requested by ${mentionOf(requestedBy)}.`, { keep: true });
  } catch {
    /* non-fatal */
  }
  const latest = await getResolutionRequest(env, incidentId);
  return latest && { ...latest, card_posted: cardPosted };
}

/**
 * Take the job of posting an open request's card, if it has none and nobody else
 * is posting it. The claim is atomic, so of several repeats at once one posts.
 */
async function claimMissingCard(env: Env, req: ResolutionRequest): Promise<boolean> {
  const card = await new D1Db(env.DB).get<{ ts: string }>(
    `SELECT ts FROM incident_suggestions
       WHERE incident_id = ? AND kind = 'confirm_resolve' AND json_extract(payload, '$.requestedAt') = ? LIMIT 1`,
    [req.incident_id, req.requested_at],
  );
  if (card) return false;
  const claimed = await env.DB.prepare(
    `UPDATE incident_resolution_requests SET card_claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE incident_id = ? AND confirmed_at IS NULL AND requested_at = ?
         AND (card_claimed_at IS NULL OR card_claimed_at < ?)`,
  )
    .bind(req.incident_id, req.requested_at, new Date(Date.now() - CARD_CLAIM_STALE_SECONDS * 1000).toISOString())
    .run();
  return !!claimed.meta?.changes;
}

/**
 * Post a request's Confirm card; the caller holds its card claim. Returns false,
 * with the claim released for the next try, when Slack didn't take it.
 */
async function postConfirmCard(env: Env, channelId: string, req: ResolutionRequest): Promise<boolean> {
  let ts: string;
  const roles: RoleHolders = {};
  try {
    const { results } = await env.DB.prepare(
      "SELECT role, slack_user_id FROM incident_roles WHERE incident_id = ? AND role IN ('engineering_lead','customer_support_lead')",
    )
      .bind(req.incident_id)
      .all<{ role: "engineering_lead" | "customer_support_lead"; slack_user_id: string }>();
    for (const r of results ?? []) roles[r.role] = r.slack_user_id;
  } catch {
    /* hint only: fall back to the generic wording */
  }
  try {
    ts = await buildSlack(env).postBlocks(
      channelId,
      `Resolve requested by ${mentionOf(req.requested_by)}. A different person should confirm: click Confirm resolve, or Cancel.`,
      confirmResolveBlocks(req.requested_by, req.note, roles),
    );
  } catch (e) {
    console.error(`[resolve] ${req.incident_id}: the confirm card couldn't be posted: ${e instanceof Error ? e.message : String(e)}`);
    await env.DB.prepare(
      "UPDATE incident_resolution_requests SET card_claimed_at = NULL WHERE incident_id = ? AND requested_at = ?",
    )
      .bind(req.incident_id, req.requested_at)
      .run()
      .catch(() => {});
    return false;
  }
  try {
    // Track the card so confirm/cancel can rewrite it. ui "buttons": reactions
    // on it are ignored (only cards from before the buttons take ✅/❌).
    await recordSuggestion(env, {
      incidentId: req.incident_id,
      channel: channelId,
      ts,
      kind: "confirm_resolve",
      payload: { requestedBy: req.requested_by, ui: "buttons", requestedAt: req.requested_at },
    });
  } catch {
    /* non-fatal: the card is up */
  }
  return true;
}

/** What a Slack requester is told when their request has no card (#580). */
export const RESOLVE_CARD_FAILED_TEXT =
  "Your resolve request is saved, but its confirm card couldn't be posted in this channel. " +
  "Someone else can confirm it on the incident's web page. To get the card, check the bot is in this channel and request resolve again.";

/**
 * Tell the requester, privately, that the card didn't post. The bot is often not
 * in the channel at this point, so an ephemeral post would fail too: Slack's
 * response_url works without membership and is tried first. Best-effort.
 */
export async function tellCardNotPosted(
  env: Env,
  channelId: string,
  userId: string,
  responseUrl?: string,
): Promise<void> {
  if (responseUrl && /^https:\/\/hooks\.slack\.com\//.test(responseUrl)) {
    const res = await fetch(responseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text: RESOLVE_CARD_FAILED_TEXT }),
    }).catch(() => null);
    if (res?.ok) return;
  }
  await postReactionHint(env, channelId, userId, RESOLVE_CARD_FAILED_TEXT);
}

export type ConfirmOutcome =
  | { ok: true }
  | { ok: false; reason: "no_request" | "same_person" | "stale_card" };

/**
 * True when the card with this ts belongs to a DIFFERENT request than the one
 * now open (an older card that was left behind). Cards from before requests
 * were stamped (no requestedAt) are treated as current.
 */
async function isStaleCard(env: Env, incidentId: string, cardTs: string | undefined, req: ResolutionRequest): Promise<boolean> {
  if (!cardTs) return false;
  const row = await new D1Db(env.DB).get<{ payload: string | null }>(
    "SELECT payload FROM incident_suggestions WHERE incident_id = ? AND kind = 'confirm_resolve' AND ts = ?",
    [incidentId, cardTs],
  );
  if (!row?.payload) return false;
  try {
    const at = (JSON.parse(row.payload) as { requestedAt?: string }).requestedAt;
    return !!at && at !== req.requested_at;
  } catch {
    return false;
  }
}

/** Rewrite the card of a request that a newer request replaced, so it has no live buttons. */
async function closeSupersededCard(env: Env, incidentId: string, old: ResolutionRequest): Promise<void> {
  try {
    const db = new D1Db(env.DB);
    const cards = await db.all<{ channel: string; ts: string }>(
      "SELECT channel, ts FROM incident_suggestions WHERE incident_id = ? AND kind = 'confirm_resolve' AND status = 'pending'",
      [incidentId],
    );
    for (const c of cards) {
      await db.run("UPDATE incident_suggestions SET status = 'rejected', decided_by = 'system', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE channel = ? AND ts = ?", [c.channel, c.ts]);
      const why = "replaced by a newer request";
      await buildSlack(env).updateMessage(
        c.channel,
        c.ts,
        `Resolve request replaced. Requested by ${mentionOf(old.requested_by)}.`,
        cancelledResolveBlocks(old, why),
      );
    }
  } catch {
    /* non-fatal */
  }
}

/**
 * Confirm resolution. Must be a DIFFERENT person than the requester (two-person
 * integrity). On success, performs the real resolve and clears the request.
 */
export async function confirmResolve(
  env: Env,
  incidentId: string,
  confirmedBy: string,
  opts: { cardTs?: string } = {},
): Promise<ConfirmOutcome> {
  const req = await getResolutionRequest(env, incidentId);
  if (!req) return { ok: false, reason: "no_request" };
  // A request that outlived a force close (inserted just after it) is void (#720).
  if (await isForceClosed(env, incidentId)) {
    await env.DB.prepare("DELETE FROM incident_resolution_requests WHERE incident_id = ? AND confirmed_at IS NULL").bind(incidentId).run();
    return { ok: false, reason: "no_request" };
  }
  // Confirming from a card that is not the current request's would sign off
  // something the confirmer never saw (#233).
  if (await isStaleCard(env, incidentId, opts.cardTs, req)) return { ok: false, reason: "stale_card" };
  // Same person across surfaces too: a Slack request (U123) confirmed from the
  // web (web:U123) is still one person.
  if (personOf(req.requested_by) === personOf(confirmedBy)) {
    return { ok: false, reason: "same_person" };
  }

  // Claim the request atomically: of several confirms arriving together (two
  // people clicking, a click plus a ✅), exactly one wins and resolves; the rest
  // find nothing left to confirm.
  const claimed = await env.DB.prepare(
    "UPDATE incident_resolution_requests SET confirmed_by = ?, confirmed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE incident_id = ? AND confirmed_at IS NULL AND requested_at = ?",
  )
    .bind(confirmedBy, incidentId, req.requested_at)
    .run();
  if (!claimed.meta?.changes) return { ok: false, reason: "no_request" };
  // Who signed off goes on the timeline before the final "resolved" entry. Kept
  // out of the resolve body itself: that body is proposed to Statuspage.
  await recordSignoffStep(
    env,
    incidentId,
    `Resolve confirmed by ${mentionOf(confirmedBy)} (requested by ${mentionOf(req.requested_by)}).`,
  );
  // Perform the actual resolve (final update, status resolved, alarm off,
  // post-mortem auto-draft) via the shared path.
  // visibleText again for requests stored before #523 with an invisible note.
  await resolveIncident(env, incidentId, visibleText(req.note) || undefined);
  try {
    const { settleSoakPrompt } = await import("./soak");
    await settleSoakPrompt(
      env,
      incidentId,
      `:white_check_mark: Soak ended. Resolved by ${mentionOf(req.requested_by)}, confirmed by ${mentionOf(confirmedBy)}.`,
    );
  } catch {
    /* non-fatal: the incident is resolved either way */
  }

  // Close out the request message itself: swap the Confirm button for who
  // confirmed, so the channel visibly shows the two-person sign-off happened.
  await markRequestConfirmed(env, incidentId, req, confirmedBy);
  return { ok: true };
}

/** On a card from before the buttons, remove the bot's own seeded ✅/❌. */
async function clearLegacyReactions(env: Env, msg: { channel: string; ts: string; payload: string | null }): Promise<void> {
  if (msg.payload?.includes('"ui":"buttons"')) return;
  const slack = buildSlack(env);
  if (!slack.removeReaction) return;
  for (const emoji of ["white_check_mark", "x"]) {
    try {
      await slack.removeReaction(msg.channel, msg.ts, emoji);
    } catch {
      /* non-fatal */
    }
  }
}

/** Strip a surface prefix (`web:`) so the same person compares equal everywhere. */
function personOf(actor: string): string {
  return actor.replace(/^web:/, "");
}

/** Render an actor for Slack: a mention for Slack user ids, plain text otherwise. */
function mentionOf(actor: string): string {
  const id = personOf(actor);
  return /^[UW][A-Z0-9]{6,}$/.test(id) ? `<@${id}>` : id;
}

/** Blocks for a confirmed (resolved) request: no button, who requested + confirmed. */
export function confirmedResolveBlocks(
  requestedBy: string,
  confirmedBy: string,
  note?: string | null,
): unknown[] {
  const detail = quotedNote(note);
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `:white_check_mark: *Resolved.* Requested by ${mentionOf(requestedBy)}, ` +
          `confirmed by ${mentionOf(confirmedBy)}.${detail}`,
      },
    },
  ];
}

async function markRequestConfirmed(
  env: Env,
  incidentId: string,
  req: ResolutionRequest,
  confirmedBy: string,
): Promise<void> {
  try {
    const db = new D1Db(env.DB);
    const msg = await db.get<{ channel: string; ts: string; payload: string | null }>(
      `SELECT channel, ts, payload FROM incident_suggestions
         WHERE incident_id = ? AND kind = 'confirm_resolve'
         ORDER BY created_at DESC LIMIT 1`,
      [incidentId],
    );
    if (!msg) return;
    // A button/web confirm leaves the suggestion pending; close it so a late ✅
    // on the old message is a no-op.
    await db.run(
      "UPDATE incident_suggestions SET status = 'accepted', decided_by = COALESCE(decided_by, ?), decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE channel = ? AND ts = ? AND status = 'pending'",
      [confirmedBy, msg.channel, msg.ts],
    );
    const text = `Resolved. Requested by ${mentionOf(req.requested_by)}, confirmed by ${mentionOf(confirmedBy)}.`;
    await buildSlack(env).updateMessage(
      msg.channel,
      msg.ts,
      text,
      confirmedResolveBlocks(req.requested_by, confirmedBy, req.note),
    );
    await clearLegacyReactions(env, msg);
  } catch {
    /* non-fatal: the incident is resolved either way */
  }
}

/**
 * Cancel a pending resolve request: someone rejected it (Cancel on the request card)
 * or the incident's status moved after it was made, so its note no longer
 * describes reality. Removes the pending request (the Confirm button, ✅ and the
 * web confirm then find nothing to confirm), closes the card's pending ✅/❌
 * suggestion, and rewrites the card to say it was cancelled and why.
 * Returns false when there was no pending request.
 */
export async function cancelResolveRequest(
  env: Env,
  incidentId: string,
  reason: { by: string } | { status: string },
  opts: { cardTs?: string } = {},
): Promise<boolean> {
  const req = await getResolutionRequest(env, incidentId);
  if (!req) return false;
  if (await isStaleCard(env, incidentId, opts.cardTs, req)) return false;
  // Only the pending request we read is removed; a confirm that won the race
  // (confirmed_at set) or a newer request (different requested_at) stays.
  const removed = await env.DB.prepare(
    "DELETE FROM incident_resolution_requests WHERE incident_id = ? AND confirmed_at IS NULL AND requested_at = ?",
  )
    .bind(incidentId, req.requested_at)
    .run();
  if (!removed.meta?.changes) return false;
  await recordSignoffStep(
    env,
    incidentId,
    "by" in reason
      ? `Resolve request by ${mentionOf(req.requested_by)} cancelled by ${mentionOf(reason.by)}.`
      : `Resolve request by ${mentionOf(req.requested_by)} cancelled: the status moved to ${reason.status} after it was made.`,
  );

  try {
    const db = new D1Db(env.DB);
    const msg = await db.get<{ channel: string; ts: string; status: string; payload: string | null }>(
      `SELECT channel, ts, status, payload FROM incident_suggestions
         WHERE incident_id = ? AND kind = 'confirm_resolve'
         ORDER BY created_at DESC LIMIT 1`,
      [incidentId],
    );
    if (!msg) return true;
    const decidedBy = "by" in reason ? reason.by : "system";
    await db.run(
      "UPDATE incident_suggestions SET status = 'rejected', decided_by = COALESCE(decided_by, ?), decided_at = COALESCE(decided_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE channel = ? AND ts = ? AND status = 'pending'",
      [decidedBy, msg.channel, msg.ts],
    );
    const why =
      "by" in reason
        ? `by ${mentionOf(reason.by)}`
        : `the status moved to ${reason.status} after it was made`;
    const text = `Resolve request cancelled (${why}). Requested by ${mentionOf(req.requested_by)}.`;
    await buildSlack(env).updateMessage(msg.channel, msg.ts, text, cancelledResolveBlocks(req, why));
    await clearLegacyReactions(env, msg);
  } catch {
    /* non-fatal: the request is gone either way */
  }
  return true;
}

/** Blocks for a cancelled request: no button, who requested and why it was cancelled. */
export function cancelledResolveBlocks(req: ResolutionRequest, why: string): unknown[] {
  const detail = quotedNote(req.note, "~");
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `:x: *Resolve request cancelled* (${why}). Requested by ${mentionOf(req.requested_by)}.${detail}\n` +
          "Request a new resolve when the incident is fixed.",
      },
    },
  ];
}

/**
 * Tell a would-be confirmer why nothing happened (only they see it). Used by the
 * Slack button and ✅ paths, which otherwise fail silently.
 */
export async function explainConfirmRefusal(
  env: Env,
  channelId: string,
  userId: string,
  outcome: ConfirmOutcome,
): Promise<void> {
  if (outcome.ok) return;
  const text =
    outcome.reason === "same_person"
      ? "You requested this resolve, so someone else needs to confirm it (two-person sign-off)."
      : outcome.reason === "stale_card"
        ? "That request is no longer open. Use the latest resolve request, or request a new one."
        : "There's no open resolve request for this incident (it may have been cancelled). Request a new resolve if it's fixed.";
  try {
    await buildSlack(env).postEphemeral(channelId, userId, text);
  } catch {
    /* non-fatal */
  }
}

/** A private, best-effort line to one person in the channel (reaction hints, #350). */
export async function postReactionHint(env: Env, channelId: string, userId: string, text: string): Promise<void> {
  try {
    await buildSlack(env).postEphemeral(channelId, userId, text);
  } catch {
    /* non-fatal */
  }
}
