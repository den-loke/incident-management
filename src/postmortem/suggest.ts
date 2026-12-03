/// <reference types="@cloudflare/workers-types" />
// Post-mortem publish suggestion: the ✅/❌ producer for kind "publish_postmortem".
//
// After resolve auto-drafts the post-mortem, the bot posts one message in the
// incident channel asking whether to publish it, records it via recordSuggestion,
// and seeds ✅/❌ so responders see the options. ✅ publishes (see
// dispatchAccept in incidents/suggestions.ts); ❌ keeps it a draft. Best-effort
// throughout: nothing here may fail the resolve.

import type { Env } from "../env";
import type { SlackClient } from "../clients/slack";
import { D1Db } from "../status/d1";
import { PostmortemStore } from "./store";
import { recordSuggestion } from "../incidents/suggestions";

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
  const link = base ? ` <${base}/incidents/${encodeURIComponent(incidentId)}|Review the draft>.` : "";
  const ts = await slack.postMessage(
    ch.channel,
    `:memo: The post-mortem draft for *${incidentId}* is ready.${link} React ✅ to publish it, or ❌ to keep it as a draft.`,
  );
  await recordSuggestion(env, {
    incidentId,
    channel: ch.channel,
    ts,
    kind: "publish_postmortem",
  });
  try {
    await slack.addReaction(ch.channel, ts, "white_check_mark");
    await slack.addReaction(ch.channel, ts, "x");
  } catch {
    /* non-fatal: reacting with ✅/❌ by hand still works */
  }
  return { posted: true, ts };
}
