/// <reference types="@cloudflare/workers-types" />
// Post-mortem publish suggestion: the producer for kind "publish_postmortem".
//
// After resolve auto-drafts the post-mortem, the bot posts one message in the
// incident channel asking whether to publish it, with Publish / Keep as draft
// buttons, and records it via recordSuggestion. Publish publishes (see
// dispatchAccept in incidents/suggestions.ts); Keep as draft keeps it a draft.
// Once decided, the message is rewritten without the buttons. Prompts posted
// before the buttons existed still take ✅/❌ reactions (legacy path).
// Best-effort throughout: nothing here may fail the resolve.

import type { Env } from "../env";
import type { SlackClient } from "../clients/slack";
import { D1Db } from "../status/d1";
import { PostmortemStore } from "./store";
import { recordSuggestion } from "../incidents/suggestions";

/** Button action_ids on the publish prompt (handled in slack/interactivity.ts). */
export const PM_PUBLISH_ACTION = "pm_publish";
export const PM_KEEP_DRAFT_ACTION = "pm_keep_draft";

/** Suggestion payload marking a button prompt (reactions on it are ignored). */
export const PM_BUTTONS_PAYLOAD = { ui: "buttons" } as const;

/** Block Kit for the pending prompt: the question plus Publish / Keep as draft. */
export function publishPromptBlocks(text: string, incidentId: string): unknown[] {
  return [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      block_id: "pm_publish_prompt",
      elements: [
        {
          type: "button",
          action_id: PM_PUBLISH_ACTION,
          style: "primary",
          text: { type: "plain_text", text: "Publish" },
          value: incidentId,
        },
        {
          type: "button",
          action_id: PM_KEEP_DRAFT_ACTION,
          text: { type: "plain_text", text: "Keep as draft" },
          value: incidentId,
        },
      ],
    },
  ];
}

export type PublishSuggestionOutcome =
  | { posted: true; ts: string }
  | { posted: false; reason: "no_channel" | "no_draft" | "already_published" | "already_suggested" };

/** Post (at most once per incident) the "publish this post-mortem draft?" suggestion. */
export async function suggestPostmortemPublish(
  env: Env,
  slack: SlackClient,
  incidentId: string,
): Promise<PublishSuggestionOutcome> {
  const db = new D1Db(env.DB);
  const ch = await db.get<{ channel: string | null }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  if (!ch?.channel) return { posted: false, reason: "no_channel" };

  const pm = await new PostmortemStore(db).get(incidentId);
  if (!pm) return { posted: false, reason: "no_draft" };
  if (pm.status === "published") return { posted: false, reason: "already_published" };

  // One live suggestion per incident: a re-resolve (or regenerate) must not
  // spam the channel with a second prompt while the first is still pending.
  const pending = await db.get<{ id: string }>(
    "SELECT id FROM incident_suggestions WHERE incident_id = ? AND kind = 'publish_postmortem' AND status = 'pending'",
    [incidentId],
  );
  if (pending) return { posted: false, reason: "already_suggested" };

  const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
  const link = base ? ` <${base}/incidents/${incidentId}|Review the draft>.` : "";
  const text = `:memo: The post-mortem draft for *${incidentId}* is ready.${link} Publish it, or keep it as a draft?`;
  const ts = await slack.postBlocks(ch.channel, text, publishPromptBlocks(text, incidentId));
  await recordSuggestion(env, {
    incidentId,
    channel: ch.channel,
    ts,
    kind: "publish_postmortem",
    payload: PM_BUTTONS_PAYLOAD,
  });
  return { posted: true, ts };
}

/**
 * Rewrite the "publish this post-mortem draft?" prompt once someone decides,
 * so the channel sees the outcome instead of stale buttons (#189). The new
 * blocks have no actions, so the buttons disappear. On a legacy ✅/❌ prompt the
 * bot's own seeded reactions are removed too (people's own reactions can't be).
 * Best-effort: a failed Slack edit never undoes the decision.
 */
export async function settlePostmortemPrompt(
  env: Env,
  slack: SlackClient,
  where: { incidentId: string; channel: string; ts: string },
  outcome: "published" | "already_published" | "kept_draft",
  userId: string,
  opts: { clearSeededReactions?: boolean } = {},
): Promise<void> {
  const base = (env.APP_BASE_URL ?? "").replace(/\/$/, "");
  const who = userId.startsWith("web:") ? `<@${userId.slice(4)}> (web)` : `<@${userId}>`;
  const text =
    outcome === "published"
      ? `:white_check_mark: The post-mortem for *${where.incidentId}* was published by ${who}.${base ? ` <${base}/incidents/${where.incidentId}|Read it>.` : ""}`
      : outcome === "already_published"
        ? `:white_check_mark: The post-mortem for *${where.incidentId}* is already published.${base ? ` <${base}/incidents/${where.incidentId}|Read it>.` : ""}`
        : `:memo: The post-mortem for *${where.incidentId}* was kept as a draft by ${who}.${base ? ` <${base}/incidents/${where.incidentId}|Edit or publish it on the web>.` : ""}`;
  try {
    await slack.updateMessage(where.channel, where.ts, text, [
      { type: "section", text: { type: "mrkdwn", text } },
    ]);
  } catch {
    /* non-fatal */
  }
  if (opts.clearSeededReactions && slack.removeReaction) {
    for (const emoji of ["white_check_mark", "x"]) {
      try {
        await slack.removeReaction(where.channel, where.ts, emoji);
      } catch {
        /* non-fatal */
      }
    }
  }
}
