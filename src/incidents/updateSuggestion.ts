// Mentions that are updates, not questions (#614). "@bot no change" or
// "@bot everyone is good to go" used to be answered like a question, and
// nothing was saved. Now a statement gets a threaded reply: "It looks like you
// want to post an update", the suggested text, and two buttons:
//   - Post update: posts it through the same path as the Post update button
//     (channel post, pinned card, timeline, stakeholder clock), credited to
//     whoever pressed it;
//   - Edit: opens the Post update form with the text filled in.
// Nothing is saved until a button is used, and a second press can't post
// twice: the suggestion is claimed first (incident_suggestions, kind
// "post_update"). The suggested text is the person's own words, lightly
// tidied, never reworded and never with anything added. It's only an update:
// it never changes the status or resolves, whatever the words say.

import type { Env } from "../env";
import type { SlackClient } from "../clients/slack";
import { D1Db } from "../status/d1";
import { defuseUpdateMarkup, escapeMrkdwn } from "../slack/escape";
import { isQuestion, stripMention } from "./intent";

export const SUGGEST_UPDATE_POST_ACTION = "suggest_update_post";
export const SUGGEST_UPDATE_EDIT_ACTION = "suggest_update_edit";
const KIND = "post_update";
/** Slack caps a button value at 2000 characters; an update this long is typed with the form. */
const MAX_TEXT = 1900;

/** Courtesies that aren't an update ("thanks", "ok", "hi"). */
const NOT_AN_UPDATE =
  /^(thanks?( you)?|thank u|ty|cheers|ta|ok(ay)?|kk?|cool|nice|great|good job|hi|hello|hey|yo|morning|gm|lol|sorry|np|no worries|nvm|never ?mind|test(ing)?)[\s.!]*$/i;

/**
 * A mention that reads as a statement about the incident ("no change",
 * "everyone is good to go"), not a question or a courtesy: offer it as an
 * update. Called only for mentions no command matched.
 */
export function looksLikeUpdate(raw: string): boolean {
  const text = stripMention(raw).replace(/<@[UW][A-Z0-9]+>/g, "").trim();
  if (text.length < 2 || text.length > MAX_TEXT) return false;
  if (isQuestion(raw)) return false;
  if (NOT_AN_UPDATE.test(text)) return false;
  // Emoji or punctuation only.
  if (!/[a-z0-9]/i.test(text.replace(/:[a-z0-9_+-]+:/gi, ""))) return false;
  return true;
}

/**
 * The person's words as an update: the bot mention removed, spacing
 * collapsed, a capital first letter and a full stop. Nothing reworded or added.
 */
export function suggestedUpdateText(raw: string): string {
  let t = stripMention(raw).replace(/\s+/g, " ").trim();
  if (!t) return "";
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (!/[.!?…)]$/.test(t)) t += ".";
  return t;
}

function offerBlocks(text: string, from: string): unknown[] {
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<@${from}> It looks like you want to post an update. Here's the suggestion:\n>${escapeMrkdwn(text).replace(/\n/g, "\n>")}`,
      },
    },
    {
      type: "actions",
      block_id: "suggest_update",
      elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Post update" }, action_id: SUGGEST_UPDATE_POST_ACTION, value: text },
        { type: "button", text: { type: "plain_text", text: "Edit" }, action_id: SUGGEST_UPDATE_EDIT_ACTION, value: text },
      ],
    },
    { type: "context", elements: [{ type: "mrkdwn", text: "Nothing is posted until you press a button." }] },
  ];
}

/** Reply in the thread with the suggestion and its buttons, and remember it. */
export async function offerUpdate(
  env: Env,
  slack: SlackClient,
  a: { incidentId: string; channel: string; threadTs: string; from: string; raw: string },
): Promise<string | null> {
  // Defused here so the preview shows what will be posted (#736).
  const text = defuseUpdateMarkup(suggestedUpdateText(a.raw)).slice(0, MAX_TEXT);
  if (!text) return null;
  const ts = await slack.postBlocks(a.channel, `It looks like you want to post an update: ${text}`, offerBlocks(text, a.from), a.threadTs);
  await new D1Db(env.DB).run(
    "INSERT OR IGNORE INTO incident_suggestions (id, incident_id, channel, ts, kind, payload) VALUES (?, ?, ?, ?, ?, ?)",
    [`sug_${crypto.randomUUID()}`, a.incidentId, a.channel, ts, KIND, JSON.stringify({ text, from: a.from })],
  );
  return ts;
}

export type PostSuggestionResult =
  | { result: "posted"; incidentId: string; text: string }
  | { result: "already"; by: string | null }
  | { result: "resolved"; incidentId: string }
  | { result: "unknown" };

/**
 * "Post update" pressed: claim the suggestion (one press wins), post it the way
 * the Post update button does, then replace the buttons with what happened.
 */
export async function postSuggestedUpdate(
  env: Env,
  slack: SlackClient,
  a: { channel: string; ts: string; userId: string },
): Promise<PostSuggestionResult> {
  const db = new D1Db(env.DB);
  const sug = await db.get<{ id: string; incident_id: string; payload: string | null; status: string; decided_by: string | null }>(
    "SELECT id, incident_id, payload, status, decided_by FROM incident_suggestions WHERE channel = ? AND ts = ? AND kind = ?",
    [a.channel, a.ts, KIND],
  );
  if (!sug) return { result: "unknown" };
  if (sug.status !== "pending") return { result: "already", by: sug.decided_by };
  const now = new Date().toISOString();
  const claim = await env.DB.prepare(
    "UPDATE incident_suggestions SET status = 'accepted', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(a.userId, now, sug.id)
    .run();
  if (claim.meta.changes !== 1) return { result: "already", by: null };
  let text = "";
  try {
    // Defused again: offers stored before #736 may still hold live markup.
    text = defuseUpdateMarkup((JSON.parse(sug.payload ?? "{}") as { text?: string }).text ?? "");
  } catch {
    /* empty: refused below */
  }
  if (!text) return { result: "unknown" };
  const { postIncidentUpdate } = await import("./commands");
  if (!(await postIncidentUpdate(env, sug.incident_id, `<@${a.userId}>: ${text}`))) {
    // Resolved in the meantime: nothing was saved, so say so and free nothing up.
    await slack
      .updateMessage(a.channel, a.ts, "Not posted: the incident is resolved.", [
        { type: "section", text: { type: "mrkdwn", text: `Not posted: ${sug.incident_id} is resolved.\n>${escapeMrkdwn(text)}` } },
      ])
      .catch(() => {});
    return { result: "resolved", incidentId: sug.incident_id };
  }
  const { auditSlack } = await import("../audit/log");
  await auditSlack(env, a.userId, "incident.update.post", { type: "incident", id: sug.incident_id }, { status: null, via: "suggestion" });
  await slack
    .updateMessage(a.channel, a.ts, `Posted as an update by <@${a.userId}>: ${text}`, [
      { type: "section", text: { type: "mrkdwn", text: `:white_check_mark: Posted as an update by <@${a.userId}>:\n>${escapeMrkdwn(text)}` } },
    ])
    .catch(() => {});
  return { result: "posted", incidentId: sug.incident_id, text };
}

/** The suggestion behind an Edit press, for the prefilled form. */
export async function suggestionForEdit(
  env: Env,
  channel: string,
  ts: string,
): Promise<{ incidentId: string; text: string; pending: boolean } | null> {
  const sug = await new D1Db(env.DB).get<{ incident_id: string; payload: string | null; status: string }>(
    "SELECT incident_id, payload, status FROM incident_suggestions WHERE channel = ? AND ts = ? AND kind = ?",
    [channel, ts, KIND],
  );
  if (!sug) return null;
  let text = "";
  try {
    // Defused again: offers stored before #736 may still hold live markup.
    text = defuseUpdateMarkup((JSON.parse(sug.payload ?? "{}") as { text?: string }).text ?? "");
  } catch {
    /* empty */
  }
  return { incidentId: sug.incident_id, text, pending: sug.status === "pending" };
}

/**
 * The prefilled form was submitted (#614): claim the suggestion before anything
 * is posted, as Post update does, so the two can't both post (#724). False when
 * someone already used it. A suggestion we have no record of doesn't block the
 * form: there is no button to race with.
 */
export async function claimEditedSuggestion(env: Env, channel: string, ts: string, userId: string): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE incident_suggestions SET status = 'accepted', decided_by = ?, decided_at = ? WHERE channel = ? AND ts = ? AND kind = ? AND status = 'pending'",
  )
    .bind(userId, new Date().toISOString(), channel, ts, KIND)
    .run();
  if (res.meta.changes === 1) return true;
  const sug = await new D1Db(env.DB).get<{ id: string }>(
    "SELECT id FROM incident_suggestions WHERE channel = ? AND ts = ? AND kind = ?",
    [channel, ts, KIND],
  );
  return !sug;
}

/** Tell the person (only them) the form came too late, with their text so it isn't lost (#724). */
export async function tellAlreadyPosted(slack: SlackClient, channel: string, userId: string, text: string): Promise<void> {
  await slack
    .postEphemeral(
      channel,
      userId,
      `Not posted: that suggestion was already posted. If yours adds something, post it as a new update. You wrote:\n>${escapeMrkdwn(text).replace(/\n/g, "\n>")}`,
    )
    .catch(() => {});
}

/** Replace the offer's buttons with what the submitted form did. */
export async function settleEditedSuggestion(
  slack: SlackClient,
  a: { channel: string; ts: string; userId: string; incidentId: string; posted: boolean },
): Promise<void> {
  const [plain, mrkdwn] = a.posted
    ? [`Posted an edited update, by <@${a.userId}>.`, `:white_check_mark: <@${a.userId}> posted an edited version as the update.`]
    : ["Not posted: the incident is resolved.", `Not posted: ${a.incidentId} is resolved.`];
  await slack.updateMessage(a.channel, a.ts, plain, [{ type: "section", text: { type: "mrkdwn", text: mrkdwn } }]).catch(() => {});
}
