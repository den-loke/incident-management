/// <reference types="@cloudflare/workers-types" />
// Workspace people directory for the web pickers ("add someone to the rotation /
// a team" by name instead of a raw Slack user id). Humans only: bots, Slackbot
// and deactivated accounts are left out. Names are also written through to the
// slack_users cache that resolveNames() reads.
//
// Best-effort: if Slack can't be reached, fall back to whoever is already in
// the slack_users cache, so the picker still works on a Slack blip.

import type { Env } from "../env";
import { D1Db } from "../status/d1";

export interface Person {
  id: string;
  name: string;
}

interface SlackMember {
  id: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_app_user?: boolean;
  profile?: { display_name?: string; real_name?: string };
  real_name?: string;
  name?: string;
}

const TTL_MS = 5 * 60 * 1000;
let memo: { at: number; people: Person[] } | null = null;

let fetchOverride: ((env: Env) => Promise<Person[]>) | null = null;
/** Test seam: replace the Slack fetch (and reset the memo). */
export function __setPeopleFetch(f: ((env: Env) => Promise<Person[]>) | null): void {
  fetchOverride = f;
  memo = null;
}

function nameOf(m: SlackMember): string {
  return (
    m.profile?.real_name?.trim() ||
    m.real_name?.trim() ||
    m.profile?.display_name?.trim() ||
    m.name?.trim() ||
    m.id
  );
}

async function fetchPeople(env: Env): Promise<Person[]> {
  if (fetchOverride) return fetchOverride(env);
  if (!env.SLACK_BOT_TOKEN) throw new Error("no_slack_token");
  const out: Person[] = [];
  let cursor = "";
  for (let i = 0; i < 20; i++) {
    const params = new URLSearchParams({ limit: "200" });
    if (cursor) params.set("cursor", cursor);
    const res = await fetch("https://slack.com/api/users.list", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: params.toString(),
    });
    const data = (await res.json()) as {
      ok: boolean;
      error?: string;
      members?: SlackMember[];
      response_metadata?: { next_cursor?: string };
    };
    if (!data.ok) throw new Error(`slack users.list failed: ${data.error}`);
    for (const m of data.members ?? []) {
      if (m.deleted || m.is_bot || m.is_app_user || m.id === "USLACKBOT") continue;
      out.push({ id: m.id, name: nameOf(m) });
    }
    cursor = data.response_metadata?.next_cursor ?? "";
    if (!cursor) break;
  }
  return out;
}

/** Everyone in the workspace, sorted by name. */
export async function listPeople(env: Env): Promise<Person[]> {
  if (memo && Date.now() - memo.at < TTL_MS) return memo.people;
  const db = new D1Db(env.DB);
  let people: Person[];
  try {
    people = await fetchPeople(env);
    const now = new Date().toISOString();
    for (const p of people) {
      await db.run(
        "INSERT INTO slack_users (slack_user_id, display_name, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(slack_user_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at",
        [p.id, p.name, now],
      );
    }
  } catch (e) {
    console.log(`[people] falling back to cache: ${String(e)}`);
    const rows = await db.all<{ slack_user_id: string; display_name: string }>(
      "SELECT slack_user_id, display_name FROM slack_users",
    );
    people = rows.map((r) => ({ id: r.slack_user_id, name: r.display_name }));
    people.sort((a, b) => a.name.localeCompare(b.name));
    return people; // don't memoise a fallback
  }
  people.sort((a, b) => a.name.localeCompare(b.name));
  memo = { at: Date.now(), people };
  return people;
}
