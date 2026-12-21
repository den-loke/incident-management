/// <reference types="@cloudflare/workers-types" />
// Feature request board (#164). An Upvoty-style list where anyone signed in can
// suggest a feature or improvement, see everyone else's, and upvote them (one
// vote each, toggleable). Status is a fixed list; only Engineering changes it.
// The author's own vote is added on submit, like Upvoty.
//
// "Public" here means visible to everyone signed in to the app. The board sits
// behind Sign in with Slack like every other page (NORTH_STAR invariant 3: no
// public, unauthenticated pages).

import type { Env } from "../env";
import { visibleText } from "../incidents/visibleText";
import { D1Db } from "../status/d1";
import { isTeamMember } from "../teams/service";

export const REQUEST_STATUSES = ["open", "planned", "in_progress", "done", "declined"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export function isRequestStatus(v: unknown): v is RequestStatus {
  return typeof v === "string" && (REQUEST_STATUSES as readonly string[]).includes(v);
}

export const STATUS_LABEL: Record<RequestStatus, string> = {
  open: "Open",
  planned: "Planned",
  in_progress: "In progress",
  done: "Done",
  declined: "Declined",
};

export const TITLE_MAX = 140;
export const DETAILS_MAX = 4000;

export type RequestSort = "votes" | "new";

export interface FeatureRequest {
  id: string;
  title: string;
  details: string | null;
  status: RequestStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
  votes: number;
  /** Whether the viewer has upvoted it. */
  voted: boolean;
}

interface Row extends Omit<FeatureRequest, "voted"> {
  voted: number;
}

function hydrate(r: Row): FeatureRequest {
  return { ...r, votes: Number(r.votes) || 0, voted: Number(r.voted) > 0 };
}

const SELECT = `
  SELECT r.id, r.title, r.details, r.status, r.created_by, r.created_at, r.updated_at,
         (SELECT COUNT(*) FROM feature_request_votes v WHERE v.request_id = r.id) AS votes,
         (SELECT COUNT(*) FROM feature_request_votes v WHERE v.request_id = r.id AND v.user_id = ?) AS voted
  FROM feature_requests r`;

/** Only Engineering triages: changes status. */
export function canTriageRequests(env: Env, userId: string): Promise<boolean> {
  return isTeamMember(env, "engineering", userId);
}

export type ValidationError = "title_required" | "title_too_long" | "details_too_long";

export function validateRequest(title: string, details: string): ValidationError | null {
  if (!title) return "title_required";
  if (title.length > TITLE_MAX) return "title_too_long";
  if (details.length > DETAILS_MAX) return "details_too_long";
  return null;
}

export async function listRequests(
  env: Env,
  viewer: string,
  opts: { sort?: RequestSort; status?: RequestStatus } = {},
): Promise<FeatureRequest[]> {
  const params: unknown[] = [viewer];
  let where = "";
  if (opts.status) {
    where = " WHERE r.status = ?";
    params.push(opts.status);
  }
  const order = opts.sort === "new" ? "r.created_at DESC" : "votes DESC, r.created_at DESC";
  const rows = await new D1Db(env.DB).all<Row>(`${SELECT}${where} ORDER BY ${order} LIMIT 500`, params);
  return rows.map(hydrate);
}

export async function getRequest(env: Env, id: string, viewer: string): Promise<FeatureRequest | null> {
  const row = await new D1Db(env.DB).get<Row>(`${SELECT} WHERE r.id = ?`, [viewer, id]);
  return row ? hydrate(row) : null;
}

/** Submit a request. The author's upvote is added with it. */
export async function createRequest(
  env: Env,
  input: { title: string; details?: string | null; createdBy: string },
): Promise<FeatureRequest> {
  const id = `fr_${crypto.randomUUID()}`;
  const db = new D1Db(env.DB);
  const details = visibleText(input.details) || null;
  await db.run(
    "INSERT INTO feature_requests (id, title, details, status, created_by) VALUES (?, ?, ?, 'open', ?)",
    [id, visibleText(input.title), details, input.createdBy],
  );
  await db.run("INSERT OR IGNORE INTO feature_request_votes (request_id, user_id) VALUES (?, ?)", [id, input.createdBy]);
  return (await getRequest(env, id, input.createdBy))!;
}

/** Set the viewer's vote (idempotent). Returns the new count, or null if the request is gone. */
export async function setVote(
  env: Env,
  id: string,
  userId: string,
  voted: boolean,
): Promise<{ votes: number; voted: boolean } | null> {
  const db = new D1Db(env.DB);
  const exists = await db.get<{ id: string }>("SELECT id FROM feature_requests WHERE id = ?", [id]);
  if (!exists) return null;
  if (voted) {
    await db.run("INSERT OR IGNORE INTO feature_request_votes (request_id, user_id) VALUES (?, ?)", [id, userId]);
  } else {
    await db.run("DELETE FROM feature_request_votes WHERE request_id = ? AND user_id = ?", [id, userId]);
  }
  const r = await getRequest(env, id, userId);
  return r ? { votes: r.votes, voted: r.voted } : null;
}

export async function updateRequest(
  env: Env,
  id: string,
  patch: { title?: string; details?: string | null; status?: RequestStatus },
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.title !== undefined) {
    sets.push("title = ?");
    params.push(visibleText(patch.title));
  }
  if (patch.details !== undefined) {
    sets.push("details = ?");
    params.push(visibleText(patch.details) || null);
  }
  if (patch.status !== undefined) {
    sets.push("status = ?");
    params.push(patch.status);
  }
  if (sets.length === 0) return;
  sets.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  params.push(id);
  await new D1Db(env.DB).run(`UPDATE feature_requests SET ${sets.join(", ")} WHERE id = ?`, params);
}

/** Delete a request and its votes atomically. */
export async function deleteRequest(env: Env, id: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM feature_request_votes WHERE request_id = ?").bind(id),
    env.DB.prepare("DELETE FROM feature_requests WHERE id = ?").bind(id),
  ]);
}

/** Absolute link to the board (or one request on it), for Slack replies. */
export function boardUrl(env: Env, id?: string): string {
  const base = (env.APP_BASE_URL ?? "").replace(/\/+$/, "");
  return `${base}/requests${id ? `?id=${encodeURIComponent(id)}` : ""}`;
}
