// Chat never acts on an incident by itself (#200).
//
// A chat line that merely started with "declare" or "resolve" ("Declare victory,
// the deploy went fine", "resolve might be tricky") used to open an incident or
// post a resolve request. Now:
//  - outside incident channels, plain chat is ignored; only /incident or an
//    @-mention of the bot does anything;
//  - inside an incident channel, chat that mentions resolving the incident gets
//    an ephemeral "Request resolve?" button only the sender sees; the click acts.
import type { Env } from "../env";
import { escapeMrkdwn } from "./escape";

export const CONFIRM_RESOLVE_REQUEST_ACTION = "confirm_resolve_request";
export const DISMISS_TRIGGER_ACTION = "dismiss_trigger";

/** Slack caps a button value at 2000 characters. */
const MAX_VALUE = 1900;

function confirmBlocks(question: string, actionId: string, label: string, value: string): unknown[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: question } },
    {
      type: "actions",
      elements: [
        { type: "button", style: "danger", action_id: actionId, text: { type: "plain_text", text: label }, value: value.slice(0, MAX_VALUE) },
        { type: "button", action_id: DISMISS_TRIGGER_ACTION, text: { type: "plain_text", text: "No, just chatting" }, value: "dismiss" },
      ],
    },
  ];
}

/** Ephemeral prompt for a plain "resolve …" message in an incident channel. */
export function resolvePrompt(incidentId: string, note: string | undefined): { text: string; blocks: unknown[] } {
  const text = `Resolve ${incidentId}?`;
  return {
    text,
    blocks: confirmBlocks(
      `Resolve this incident (*${incidentId}*)${note ? ` with the note "${escapeMrkdwn(note)}"` : ""}? A different person then confirms it.`,
      CONFIRM_RESOLVE_REQUEST_ACTION,
      "Request resolve",
      note ?? "",
    ),
  };
}

/** Remove the ephemeral prompt once it's answered (best-effort; needs response_url). */
export async function closePrompt(responseUrl: string | undefined): Promise<void> {
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return;
  await fetch(responseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ delete_original: true }),
  }).catch(() => {});
}

export type { Env };
