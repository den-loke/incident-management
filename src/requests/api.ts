/// <reference types="@cloudflare/workers-types" />
// HTTP routes for the feature request board (#164). All session-gated.
//
//   GET    /api/feature-requests?sort=votes|new&status=<status>
//   POST   /api/feature-requests              {title, details?}
//   POST   /api/feature-requests/:id/vote     {voted: boolean}
//   PATCH  /api/feature-requests/:id          {title?, details?, status?}
//   DELETE /api/feature-requests/:id
//
// Who can do what: anyone signed in submits and votes. The author edits or
// deletes their own request while it's still open. Engineering changes status
// and can edit or delete anything (moderation).

import { Body } from "../http/validate";
import type { Env } from "../env";
import { getSession } from "../auth/oidc";
import { recordAudit } from "../audit/log";
import { resolveNames } from "../slack/directory";
import { escapeMrkdwn } from "../slack/escape";
import type { SlackClient } from "../clients/slack";
import { WebApiSlackClient } from "../clients/slack";
import { FakeSlackClient } from "../clients/fakeSlack";
import {
  STATUS_LABEL,
  boardUrl,
  canTriageRequests,
  createRequest,
  deleteRequest,
  getRequest,
  isRequestStatus,
  listRequests,
  setVote,
  updateRequest,
  validateRequest,
  type RequestStatus,
} from "./service";

let slackOverride: ((env: Env) => SlackClient) | undefined;
export function __setRequestsSlackClient(f: ((env: Env) => SlackClient) | undefined): void {
  slackOverride = f;
}
function buildSlack(env: Env): SlackClient {
  if (slackOverride) return slackOverride(env);
  if (env.AUTH_MODE === "bypass") return new FakeSlackClient(true);
  return new WebApiSlackClient(env.SLACK_BOT_TOKEN);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Title and details: a string (trimmed) or absent. null details means none.
// A wrong type is refused: it used to save as "" (wiping the details on an
// edit). Body readers throw BadRequest, answered by the worker's fetch entry.
const titleOf = (b: Body): string => b.string("title", "title_required", { trim: true }) ?? "";
const detailsOf = (b: Body): string => b.nullableString("details", "invalid_details", { trim: true }) ?? "";

/** Returns a Response for a feature-request route, or null when the path isn't ours. */
export async function handleFeatureRequestRoute(
  request: Request,
  env: Env,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response | null> {
  const base = "/api/feature-requests";
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return null;

  const session = await getSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);
  const me = session.user_id;
  const actor = `web:${me}`;

  if (url.pathname === base && request.method === "GET") {
    const sort = url.searchParams.get("sort") === "new" ? "new" : "votes";
    const statusParam = url.searchParams.get("status");
    const status = isRequestStatus(statusParam) ? statusParam : undefined;
    const requests = await listRequests(env, me, { sort, status });
    const user_names = await resolveNames(env, [...new Set(requests.map((r) => r.created_by))]);
    return json({ requests, user_names, can_triage: await canTriageRequests(env, me), viewer: me });
  }

  if (url.pathname === base && request.method === "POST") {
    const b = await Body.from(request);
    const title = titleOf(b);
    const details = detailsOf(b);
    const invalid = validateRequest(title, details);
    if (invalid) return json({ error: invalid }, 400);
    const created = await createRequest(env, { title, details, createdBy: me });
    await recordAudit(env, {
      actor,
      action: "feature_request.create",
      target_type: "feature_request",
      target_id: created.id,
      detail: { title },
    });
    return json(created, 201);
  }

  const m = url.pathname.match(/^\/api\/feature-requests\/([^/]+)(\/vote)?$/);
  if (!m) return json({ error: "not_found" }, 404);
  const id = decodeURIComponent(m[1]);

  if (m[2]) {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const voted = (await Body.from(request)).boolean("voted", "voted_boolean_required");
    if (voted === undefined) return json({ error: "voted_boolean_required" }, 400);
    const out = await setVote(env, id, me, voted);
    return out ? json(out) : json({ error: "not_found" }, 404);
  }

  const existing = await getRequest(env, id, me);
  if (!existing) return json({ error: "not_found" }, 404);
  const triager = await canTriageRequests(env, me);
  const ownOpen = existing.created_by === me && existing.status === "open";

  if (request.method === "PATCH") {
    const b = await Body.from(request);
    const body = b.raw;
    const patch: { title?: string; details?: string | null; status?: RequestStatus } = {};
    if ("status" in body) {
      if (!isRequestStatus(body.status)) return json({ error: "invalid_status" }, 400);
      if (!triager) return json({ error: "forbidden_not_engineering" }, 403);
      patch.status = body.status;
    }
    if ("title" in body || "details" in body) {
      if (!triager && !ownOpen) return json({ error: "forbidden_not_author" }, 403);
      const title = "title" in body ? titleOf(b) : existing.title;
      const details = "details" in body ? detailsOf(b) : existing.details ?? "";
      const invalid = validateRequest(title, details);
      if (invalid) return json({ error: invalid }, 400);
      if ("title" in body) patch.title = title;
      if ("details" in body) patch.details = details;
    }
    if (Object.keys(patch).length === 0) return json({ error: "nothing_to_change" }, 400);
    await updateRequest(env, id, patch);
    const statusChanged = patch.status !== undefined && patch.status !== existing.status;
    await recordAudit(env, {
      actor,
      action: statusChanged ? "feature_request.status" : "feature_request.edit",
      target_type: "feature_request",
      target_id: id,
      detail: statusChanged ? { from: existing.status, to: patch.status } : { fields: Object.keys(patch) },
    });
    if (statusChanged && existing.created_by !== me) {
      // Let the author know their request moved (best-effort DM).
      const text =
        `Your feature request *${escapeMrkdwn(existing.title)}* is now *${STATUS_LABEL[patch.status!]}* ` +
        `(changed by <@${me}>). <${boardUrl(env, id)}|View it on the board>`;
      ctx.waitUntil(buildSlack(env).postMessage(existing.created_by, text).then(() => undefined, () => undefined));
    }
    return json(await getRequest(env, id, me));
  }

  if (request.method === "DELETE") {
    if (!triager && !ownOpen) return json({ error: "forbidden_not_author" }, 403);
    await deleteRequest(env, id);
    await recordAudit(env, {
      actor,
      action: "feature_request.delete",
      target_type: "feature_request",
      target_id: id,
      detail: { title: existing.title, votes: existing.votes },
    });
    return json({ ok: true });
  }

  return json({ error: "method_not_allowed" }, 405);
}
