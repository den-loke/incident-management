/// <reference types="@cloudflare/workers-types" />
import { configureSeverityScheme, severitySchemeView } from "./status/severityScheme";
import {
  parseDefinitionEdits,
  refreshSeverityDefinitions,
  saveSeverityDefinitions,
  severityDefinitionsView,
} from "./status/severityDefinitions";
import { isRegionId, parseRegions, setIncidentRegions } from "./regions";
import { parseComponentIds, refreshCardQuietly, setIncidentComponents } from "./incidentComponents";
import type { Env } from "./env";
import { verifySlackRequest } from "./slack/verify";
import { routeSlackEvent } from "./router";
import { handleSlackInteractivity } from "./slack/interactivity";
import { handleSlackCommand } from "./slack/commands";
import {
  getSession,
  handleCallback,
  handleLogin,
  handleLogout,
  legacyDashboardRedirect,
} from "./auth/oidc";
import { loadIncidentView, loadStatus } from "./ui/statusPage";
import {
  agoText,
  declareIncident,
  postIncidentUpdate,
} from "./incidents/commands";
import { isBareDrillTag } from "./incidents/drills";
import { requestResolve, confirmResolve } from "./incidents/jointResolve";
import { setSeverity } from "./incidents/severity";
import { buildDecisionFlow } from "./incidents/decisionFlow";
import { createJiraForIncident, linkExistingJira } from "./incidents/externalLinks";
import { recordAudit, listAudit, auditSlack } from "./audit/log";
import {
  INCIDENT_STATUSES,
  isIncidentSeverity,
  isRoutingPath,
  type IncidentStatus,
} from "./status/types";
import { D1Db } from "./status/d1";
import { InternalStatusSink } from "./status/internalSink";
import { PostmortemStore } from "./postmortem/store";
import { generatePostmortemDraft } from "./postmortem/service";
import { buildPostIncidentFlow } from "./postmortem/postIncidentFlow";
import { buildIssueTracker } from "./clients/jira";
import { buildReport, normalizePeriod, periodWindow, reportToCsv } from "./reporting/service";
import { buildInsights } from "./reporting/insights";
import { listFollowUps, listIncidentHistory } from "./reporting/followups";
import { runOncallScheduled } from "./oncall/cron";
import { verifyAlertSignature } from "./oncall/alertVerify";
import { getAlert, ingestAlert } from "./oncall/alerts";
import { mapZendeskWebhook, verifyZendeskSignature, type ZendeskWebhookBody } from "./oncall/zendesk";
import { resolveTeams, setTeamMember, isTeamKey } from "./teams/service";
import { StakeholderStore } from "./stakeholders/store";
import { resolveNames } from "./slack/directory";
import { dispatchMcp, readMcpBearer, type McpCaller } from "./mcp/server";
import { authenticateUserToken, authorizationServerMetadata, emaConfig, handleTokenRequest, protectedResourceMetadata, wwwAuthenticate } from "./mcp/userAuth";
import { authorizeAgent, canManageAgentTokens, createAgentToken, listAgentTokens, revokeAgentToken } from "./mcp/agentTokens";
import { handlePracticeRequest } from "./practice/api";
import { handleFeatureRequestRoute } from "./requests/api";
import { ackAlert, ackAlertBySlackMessage, isRecoveredUnpromoted, promoteAlertToIncident } from "./oncall/escalation";
import { routeNewAlert } from "./oncall/routing";
import { setOverride } from "./oncall/rotation";
import { addResponder, updateResponder, removeResponder, reorderResponders, syncRosterFromEngineering } from "./oncall/roster";
import {
  scheduleMaintenance,
  listMaintenance,
  cancelMaintenance,
} from "./maintenance/service";
import { buildOncallSection } from "./oncall/webApi";
import { handleTwilioSms, handleTwilioVoice } from "./oncall/twilioWebhook";
import { ACCEPT_EMOJI, applyReaction } from "./incidents/suggestions";

export { Incident } from "./incident";
export { IncidentCounter } from "./counter";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Scan any JSON-serializable value for Slack user ids (U…/W…) so we can resolve
 * them to display names in one batch. Matches Slack's id shape on string values. */
function collectUserIds(payload: unknown): string[] {
  const ids = new Set<string>();
  const re = /^[UW][A-Z0-9]{6,}$/;
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      // `web:U…` is the same person acting from the dashboard, `claude:U…` from
      // the MCP connector in Claude (#382).
      const id = v.replace(/^(?:web|claude):/, "");
      if (re.test(id)) ids.add(id);
      // Mentions inside free text (timeline bodies, channel messages), e.g.
      // "<@U0BOT> set severity to sev1" — the web renders these as names (#159).
      for (const m of v.matchAll(/<@([UW][A-Z0-9]{6,})(?:\|[^>]*)?>/g)) ids.add(m[1]);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x);
    } else if (v && typeof v === "object") {
      for (const x of Object.values(v)) walk(x);
    }
  };
  walk(payload);
  return [...ids];
}

/** Parse a JSON request body, tolerating empty/invalid bodies. */
async function readJson(
  request: Request,
): Promise<Record<string, unknown> | null> {
  try {
    const v = await request.json();
    return typeof v === "object" && v !== null
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Web text limits, the same as the MCP and practice routes (#312). */
const WEB_NAME_MAX = 200;
const WEB_TEXT_MAX = 10000;
/** A field counts as sent unless it is missing, null or an empty string (the web form sends those for "not chosen"). */
function given(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "";
}
function tooLong(field: string, max: number): Response {
  return json({ error: "too_long", field, max, message: `${field} must be ${max} characters or fewer` }, 400);
}

function isIncidentStatus(v: unknown): v is IncidentStatus {
  return (
    typeof v === "string" &&
    (INCIDENT_STATUSES as readonly string[]).includes(v)
  );
}

/** Coerce an unknown JSON field to a trimmed string (empty when absent). */
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** A post-mortem action item from a request body: a string, or {id?, description}. */
function pmItem(v: unknown): { id?: string; description: string } | null {
  if (typeof v === "string") return { description: v };
  if (v && typeof v === "object" && typeof (v as { description?: unknown }).description === "string") {
    const o = v as { id?: unknown; description: string };
    return { id: typeof o.id === "string" ? o.id : undefined, description: o.description };
  }
  return null;
}

/** Look up the Slack channel that owns an incident (for posting panels). */
async function incidentChannel(env: Env, incidentId: string): Promise<string | null> {
  const row = await new D1Db(env.DB).get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return row?.channel ?? null;
}

/** True when the incident id exists in D1. Guards routes that would otherwise
 * spin up an empty Durable Object (or hit a foreign key) for a bogus id (#153). */
async function incidentExists(env: Env, incidentId: string): Promise<boolean> {
  const row = await new D1Db(env.DB).get<{ id: string }>("SELECT id FROM incidents WHERE id = ?", [incidentId]);
  return row !== null && row !== undefined;
}

async function handleSlackEvents(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // Read the raw body ONCE — signature verification needs the exact bytes.
  const rawBody = await request.text();

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  // Slack Events API URL-verification handshake. Answer it BEFORE signature
  // verification: it is a side-effect-free ownership check Slack sends when you
  // save the Request URL, and gating it on the signing secret creates a
  // chicken-and-egg failure (the URL can't verify until the secret is set, and
  // Slack reports only "didn't respond with the challenge"). Echoing the
  // challenge here is safe — no state is touched.
  if (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { type?: string }).type === "url_verification"
  ) {
    const challenge = (payload as { challenge?: string }).challenge ?? "";
    return json({ challenge });
  }

  // Every real event MUST be signature-verified before it touches any state.
  const result = await verifySlackRequest(
    request.headers,
    rawBody,
    env.SLACK_SIGNING_SECRET,
  );
  if (!result.ok) return json({ error: result.reason }, 401);

  // Ack within 3s; route the event to the right Incident DO asynchronously.
  // Slack retries on non-2xx, so dispatch failures are re-delivered.
  // Intercept reaction_added → emoji accept/reject on a tracked app suggestion.
  const envelope = payload as {
    authorizations?: { user_id?: string }[];
    event?: {
      type?: string;
      user?: string;
      reaction?: string;
      item?: { type?: string; channel?: string; ts?: string };
    };
  };
  const ev = envelope.event;
  if (ev?.type === "reaction_added" && ev.item?.type === "message") {
    const { channel, ts } = ev.item;
    // Ignore our own bot's reactions (it seeds ✅/❌ on its suggestions).
    const ourBotUsers = (envelope.authorizations ?? []).map((a) => a.user_id);
    if (channel && ts && ev.user && ev.reaction && !ourBotUsers.includes(ev.user)) {
      const user = ev.user;
      const reaction = ev.reaction;
      ctx.waitUntil(
        applyReaction(env, channel, ts, reaction, user).then(async (out) => {
          // Not an app suggestion: a ✅ on an on-call page acks its alert.
          if (out.result !== "ignored" || out.reason !== "not_a_suggestion" || !ACCEPT_EMOJI.has(reaction)) return;
          const ack = await ackAlertBySlackMessage(env, ts, user);
          if (ack.result === "acked" && ack.alertId) {
            await auditSlack(env, user, "alert.ack", { type: "alert", id: ack.alertId }, { via: "reaction" });
          }
        }),
      );
    }
    return json({ ok: true });
  }

  ctx.waitUntil(
    routeSlackEvent(payload as Parameters<typeof routeSlackEvent>[0], env),
  );
  return json({ ok: true });
}

// Post-mortem edit limits (keeps one request from storing megabytes).
const MAINT_MAX_MS = 90 * 24 * 60 * 60 * 1000; // longest maintenance window
const MAINT_BODY_MAX = 5_000;
const PM_FIELD_MAX = 20_000;
const PM_ITEMS_MAX = 50;
const PM_ITEM_MAX = 2_000;

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    configureSeverityScheme(env); // labels in the workspace's severity scheme (#381)
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ status: "ok" });
    }

    // The team's severity definitions (#383) for the pickers built below
    // (Slack modals, MCP schemas). Cached; reloads at most every 30 s.
    await refreshSeverityDefinitions(env);

    // The workspace's severity scheme (#381): labels and which tiers can be
    // picked, for the web app to render. Not sensitive, so no session needed.
    if (request.method === "GET" && url.pathname === "/api/severity-scheme") {
      return json(severitySchemeView());
    }

    if (request.method === "POST" && url.pathname === "/slack/events") {
      return handleSlackEvents(request, env, ctx);
    }

    if (request.method === "POST" && url.pathname === "/slack/interactivity") {
      return handleSlackInteractivity(request, env, ctx);
    }

    if (request.method === "POST" && url.pathname === "/slack/commands") {
      return handleSlackCommand(request, env, ctx);
    }

    // --- Dashboard auth routes (OIDC). Not HMAC-gated. ---
    if (request.method === "GET" && url.pathname === "/auth/login") {
      return handleLogin(url, env);
    }
    if (request.method === "GET" && url.pathname === "/auth/callback") {
      return handleCallback(request, url, env);
    }
    if (request.method === "GET" && url.pathname === "/auth/logout") {
      return handleLogout(url);
    }

    // --- Status JSON for the SPA, gated behind a Slack session. ---
    if (request.method === "GET" && url.pathname === "/api/status") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const data = await loadStatus(env, session);
      const user_names = await resolveNames(env, collectUserIds(data));
      return json({ ...data, user_names });
    }

    // --- One incident by id, for detail pages of incidents older than the
    // status payload's recent window (#154). Session-gated. ---
    const incMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)$/);
    if (request.method === "GET" && incMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const incident = await loadIncidentView(env, decodeURIComponent(incMatch[1]));
      if (!incident) return json({ error: "not_found" }, 404);
      const user_names = await resolveNames(env, collectUserIds(incident));
      return json({ incident, user_names });
    }

    // --- On-call alert ingestion (public, HMAC-verified). See docs/SPEC_ONCALL.md §4.
    // Not session-gated — monitoring sources sign the raw body with ONCALL_ALERT_SECRET.
    if (request.method === "POST" && url.pathname === "/api/alerts") {
      const raw = await request.text();
      const ok = await verifyAlertSignature(request.headers, raw, env.ONCALL_ALERT_SECRET);
      if (!ok) return json({ error: "bad_signature" }, 401);
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      const title = typeof parsed?.title === "string" ? parsed.title.trim() : "";
      const status = parsed?.status === "resolved" ? "resolved" : "firing";
      if (status === "firing" && !title) return json({ error: "title_required" }, 400);
      const outcome = await ingestAlert(env, {
        title,
        body: typeof parsed?.body === "string" ? parsed.body : undefined,
        severity: typeof parsed?.severity === "string" ? parsed.severity : undefined,
        dedup_key: typeof parsed?.dedup_key === "string" ? parsed.dedup_key : undefined,
        status,
        route: parsed?.route === "external" ? "external" : "internal",
      });
      // A genuinely new firing alert is ROUTED: internal → page on-call; external
      // (upstream/partner) → post a comms notice, don't page. See oncall/routing.ts.
      if (outcome.result === "created") {
        ctx.waitUntil(routeNewAlert(env, outcome.alert));
      }
      return json(outcome, outcome.result === "created" ? 201 : 200);
    }

    // --- Zendesk webhook receiver: one more alert SOURCE (adapter over the same
    // pipeline). Zendesk trigger webhook POSTs here, signed with a shared secret
    // (X-Signature: sha256=<hex> over the raw body) keyed on ZENDESK_WEBHOOK_SECRET.
    // See docs/DEPLOY.md. Defaults to route:"external" (customer-facing). ---
    if (request.method === "POST" && url.pathname === "/api/alerts/zendesk") {
      const raw = await request.text();
      const ok = await verifyZendeskSignature(request.headers, raw, env.ZENDESK_WEBHOOK_SECRET);
      if (!ok) return json({ error: "bad_signature" }, 401);
      let parsed: ZendeskWebhookBody | null = null;
      try {
        parsed = raw ? (JSON.parse(raw) as ZendeskWebhookBody) : null;
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      const mapped = parsed ? mapZendeskWebhook(parsed) : null;
      if (!mapped) return json({ error: "unmappable_payload" }, 400);
      const outcome = await ingestAlert(env, mapped.input);
      if (outcome.result === "created") {
        ctx.waitUntil(routeNewAlert(env, outcome.alert));
      }
      return json(outcome, outcome.result === "created" ? 201 : 200);
    }

    // --- Inbound Twilio phone-ack webhooks (public, X-Twilio-Signature-verified).
    // See docs/SPEC_ONCALL.md §3a. SMS reply Y/ACK or voice press-1 acks the alert,
    // resolving to the same oncall_ack path as the Slack button.
    if (request.method === "POST" && url.pathname === "/api/twilio/sms") {
      return handleTwilioSms(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/twilio/voice") {
      return handleTwilioVoice(request, env);
    }

    // --- On-call web section (read + actions), gated behind a Slack session.
    // Actions reuse the SAME functions the Slack buttons drive. See §6.
    if (request.method === "GET" && url.pathname === "/api/oncall") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const section = await buildOncallSection(env);
      const user_names = await resolveNames(env, collectUserIds(section));
      return json({ ...section, user_names });
    }

    // --- Workspace people (humans only) for the web pickers. GET /api/people ---
    if (request.method === "GET" && url.pathname === "/api/people") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const { listPeople } = await import("./slack/people");
      return json({ people: await listPeople(env) });
    }

    // --- Response teams (linked Slack user groups), session-gated. Read-only —
    // membership is managed in Slack. GET /api/teams ---
    if (request.method === "GET" && url.pathname === "/api/teams") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const teams = await resolveTeams(env);
      // Home-tab opt-in stakeholders are a separate source from the linked
      // Stakeholders usergroup; surface both so the web Teams page lists who
      // actually gets invited to new incident channels.
      const stakeholder_optins = await new StakeholderStore(new D1Db(env.DB)).list();
      // Drill teams (#317): who takes part in drills, and whose turn the next drill page is.
      const { resolveDrillTeams, drillOnCall, drillTurn } = await import("./teams/drill");
      const drill_teams = await resolveDrillTeams(env);
      const drill_next_page = (await drillOnCall(env, await drillTurn(env)))?.id ?? null;
      const teamIds = [...teams, ...drill_teams].flatMap((t) => t.members);
      const user_names = await resolveNames(env, [...teamIds, ...stakeholder_optins]);
      return json({ teams, stakeholder_optins, drill_teams, drill_next_page, user_names });
    }

    // --- Drill team membership (#317). Session-gated; anyone signed in may edit,
    // as with the app-managed response teams.
    // POST /api/drill-teams/:key/members {user_id, phone?} · DELETE /api/drill-teams/:key/members/:user_id
    const drillMemberMatch = url.pathname.match(/^\/api\/drill-teams\/([^/]+)\/members(?:\/([^/]+))?$/);
    if (drillMemberMatch && (request.method === "POST" || request.method === "DELETE")) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const { isDrillTeamKey, isPhone, addDrillTeamMember, removeDrillTeamMember } = await import("./teams/drill");
      const key = decodeURIComponent(drillMemberMatch[1]);
      if (!isDrillTeamKey(key)) return json({ error: "unknown_team" }, 404);
      const body = request.method === "POST" ? await readJson(request) : null;
      const userId =
        request.method === "POST"
          ? typeof body?.user_id === "string" ? body.user_id.trim() : ""
          : drillMemberMatch[2] ? decodeURIComponent(drillMemberMatch[2]) : "";
      if (!/^[UW][A-Z0-9]{6,}$/.test(userId)) return json({ error: "user_id_invalid" }, 400);
      let changed: boolean;
      if (request.method === "POST") {
        let phone: string | null | undefined;
        if (body?.phone === null || body?.phone === "") phone = null;
        else if (typeof body?.phone === "string") {
          phone = body.phone.replace(/[\s()-]/g, "");
          if (!isPhone(phone)) return json({ error: "phone_invalid", message: "Use the international format, for example +61412345678." }, 400);
        } else if (given(body?.phone)) return json({ error: "phone_invalid" }, 400);
        changed = (await addDrillTeamMember(env, key, userId, phone)) !== "noop";
      } else {
        changed = await removeDrillTeamMember(env, key, userId);
      }
      if (changed) {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: request.method === "POST" ? "drill_team.member_set" : "drill_team.member_remove",
          target_type: "team",
          target_id: `drill:${key}`,
          detail: { user_id: userId },
        });
      }
      return json({ ok: true, changed });
    }

    // --- App-managed team membership (fallback when a team has no usable Slack
    // group, e.g. user groups deactivated on Slack's free plan). Session-gated.
    // POST /api/teams/:key/members {user_id} · DELETE /api/teams/:key/members/:user_id
    // Refused with 409 while the team is managed by a readable Slack group. ---
    const teamMemberMatch = url.pathname.match(/^\/api\/teams\/([^/]+)\/members(?:\/([^/]+))?$/);
    if (teamMemberMatch && (request.method === "POST" || request.method === "DELETE")) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const key = decodeURIComponent(teamMemberMatch[1]);
      if (!isTeamKey(key)) return json({ error: "unknown_team" }, 404);
      let userId = "";
      if (request.method === "POST") {
        const body = await readJson(request);
        userId = typeof body?.user_id === "string" ? body.user_id.trim() : "";
      } else {
        userId = teamMemberMatch[2] ? decodeURIComponent(teamMemberMatch[2]) : "";
      }
      if (!/^[UW][A-Z0-9]{6,}$/.test(userId)) return json({ error: "user_id_invalid" }, 400);
      const member = request.method === "POST";
      const outcome = await setTeamMember(env, key, userId, member);
      if (outcome === "slack_managed") return json({ error: "slack_managed" }, 409);
      if (outcome === "changed") {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: member ? "team.member_add" : "team.member_remove",
          target_type: "team",
          target_id: key,
          detail: { user_id: userId },
        });
      }
      return json({ ok: true, outcome });
    }

    // --- Feature request board (#164), session-gated. See src/requests/api.ts. ---
    if (url.pathname.startsWith("/api/feature-requests")) {
      const fr = await handleFeatureRequestRoute(request, env, url, ctx);
      if (fr) return fr;
    }

    // --- Practice API: agent-driven practice incidents, TEST deployment only.
    // Fails closed (404) unless DEPLOYMENT_ENV=test and PRACTICE_API_TOKEN set. ---
    if (url.pathname.startsWith("/api/practice/")) {
      const practice = await handlePracticeRequest(request, env, url);
      if (practice) return practice;
    }

    // --- MCP agent tokens. Listing is open to any signed-in member (so anyone
    // can see which agents can act); minting and revoking need Engineering team
    // membership. Plaintext is returned only once, by POST. ---
    if (url.pathname === "/api/mcp-agents" && (request.method === "GET" || request.method === "POST")) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      if (request.method === "GET") {
        const agents = await listAgentTokens(env);
        const user_names = await resolveNames(env, agents.map((a) => a.created_by));
        const can_manage = await canManageAgentTokens(env, session.user_id);
        return json({ agents, user_names, can_manage });
      }
      if (!(await canManageAgentTokens(env, session.user_id))) return json({ error: "forbidden_not_engineering" }, 403);
      const body = await readJson(request);
      const agentName = str(body?.agent_name).trim();
      if (!agentName || agentName.length > 120) return json({ error: "agent_name must be between 1 and 120 characters" }, 400);
      const created = await createAgentToken(env, agentName, session.user_id);
      await recordAudit(env, { actor: `web:${session.user_id}`, action: "mcp_agent_token.create", target_type: "mcp_agent", target_id: created.agent.id, detail: { agent_name: agentName } });
      return json(created, 201);
    }
    const revokeAgentMatch = url.pathname.match(/^\/api\/mcp-agents\/([^/]+)$/);
    if (request.method === "DELETE" && revokeAgentMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      if (!(await canManageAgentTokens(env, session.user_id))) return json({ error: "forbidden_not_engineering" }, 403);
      const id = decodeURIComponent(revokeAgentMatch[1]);
      if (!await revokeAgentToken(env, id)) return json({ error: "not_found" }, 404);
      await recordAudit(env, { actor: `web:${session.user_id}`, action: "mcp_agent_token.revoke", target_type: "mcp_agent", target_id: id });
      return json({ ok: true });
    }

    // --- MCP-over-HTTP; credentials resolve to a provisioned agent and all
    // requests are attributed to that immutable agent name. ---
    // Only POST is offered (no server-to-client stream), so every other method is a 405 (#327).
    if (url.pathname === "/mcp" && request.method !== "POST") {
      return new Response(JSON.stringify({ error: "method_not_allowed" }), {
        status: 405,
        headers: { Allow: "POST", "content-type": "application/json" },
      });
    }
    // Per-user sign-in through Claude (#382): discovery documents and the token
    // endpoint exist only while MCP_EMA_ISSUER and MCP_ALLOWED_EMAIL_DOMAIN are set.
    if (request.method === "GET" && (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp")) {
      if (!emaConfig(env)) return json({ error: "not_found" }, 404);
      return json(protectedResourceMetadata(url.origin));
    }
    if (request.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      if (!emaConfig(env)) return json({ error: "not_found" }, 404);
      return json(authorizationServerMetadata(url.origin));
    }
    if (request.method === "POST" && url.pathname === "/oauth/token") {
      return handleTokenRequest(request, env, async (o) => {
        if (o.ok) {
          await recordAudit(env, { actor: `claude:${o.slackUserId}`, action: "mcp_user_token.issue", target_type: "mcp_user", target_id: o.slackUserId, source: "mcp", detail: { sub: o.sub } });
        } else if (o.verified) {
          // Only refusals of a genuinely signed assertion; unsigned junk isn't logged.
          await recordAudit(env, { actor: "system:mcp-auth", action: "mcp_user_token.refuse", source: "mcp", detail: { reason: o.reason, sub: o.sub ?? null } });
        }
      });
    }

    if (request.method === "POST" && url.pathname === "/mcp") {
      const bearer = readMcpBearer(request.headers);
      // A minted agent token, or an access token issued to a person (#382).
      let caller: McpCaller | null = null;
      const agent = bearer ? await authorizeAgent(env, bearer) : null;
      if (agent) caller = { kind: "agent", agentName: agent.agent_name, tokenId: agent.id };
      else if (bearer) {
        const person = await authenticateUserToken(env, bearer);
        if (person) caller = { kind: "user", slackUserId: person.slackUserId, sub: person.sub };
      }
      if (!caller) {
        const res = json({ error: "unauthorized" }, 401);
        if (emaConfig(env)) res.headers.set("www-authenticate", wwwAuthenticate(url.origin));
        return res;
      }
      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
      }
      if (Array.isArray(payload)) {
        // JSON-RPC: an empty batch is itself an Invalid Request.
        if (!payload.length) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400);
        const out = [];
        for (const req of payload) {
          const res = await dispatchMcp(env, req, caller);
          if (res) out.push(res);
        }
        // A batch of only notifications gets no reply at all, like a single one (#400).
        return out.length ? json(out) : new Response(null, { status: 202 });
      }
      const res = await dispatchMcp(env, payload, caller);
      return res ? json(res) : new Response(null, { status: 202 });
    }

    const ackMatch = url.pathname.match(/^\/api\/oncall\/alerts\/([^/]+)\/ack$/);
    if (request.method === "POST" && ackMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const alertId = decodeURIComponent(ackMatch[1]);
      const out = await ackAlert(env, alertId, `web:${session.user_id}`);
      if (out.result === "acked") {
        await recordAudit(env, { actor: `web:${session.user_id}`, action: "alert.ack", target_type: "alert", target_id: alertId });
      }
      return json(out);
    }

    const promoteMatch = url.pathname.match(/^\/api\/oncall\/alerts\/([^/]+)\/promote$/);
    if (request.method === "POST" && promoteMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const alertId = decodeURIComponent(promoteMatch[1]);
      if (isRecoveredUnpromoted(await getAlert(env, alertId))) {
        return json({ error: "alert_recovered", message: "This alert already recovered. Declare an incident if it's still a problem." }, 409);
      }
      const res = await promoteAlertToIncident(env, alertId, `web:${session.user_id}`);
      if (res) {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "alert.promote",
          target_type: "alert",
          target_id: alertId,
          detail: { incident_id: res.incidentId },
        });
        return json(res);
      }
      // Null is either an unknown alert or a promotion still in flight elsewhere.
      const known = await new D1Db(env.DB).get<{ id: string }>("SELECT id FROM oncall_alerts WHERE id = ?", [alertId]);
      return known ? json({ error: "promotion_in_progress" }, 409) : json({ error: "not_found" }, 404);
    }

    // Attach an open alert to an incident that is already open (#227).
    const attachMatch = url.pathname.match(/^\/api\/oncall\/alerts\/([^/]+)\/attach$/);
    if (request.method === "POST" && attachMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const alertId = decodeURIComponent(attachMatch[1]);
      const body = (await request.json().catch(() => null)) as { incident_id?: unknown } | null;
      const incidentId = typeof body?.incident_id === "string" ? body.incident_id.trim() : "";
      if (!incidentId || incidentId.length > 64) return json({ error: "incident_id_required" }, 400);
      const { attachAlertToIncident, attachRefusalText } = await import("./oncall/attach");
      const out = await attachAlertToIncident(env, alertId, incidentId, `web:${session.user_id}`);
      if (out.result === "attached") {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "alert.attach",
          target_type: "alert",
          target_id: alertId,
          detail: { incident_id: incidentId },
        });
        return json({ incidentId: out.incidentId });
      }
      const notFound = out.reason === "alert_not_found" || out.reason === "incident_not_found";
      return json(
        { error: out.reason, message: attachRefusalText(out.reason, out.incidentId), incident_id: out.incidentId ?? null },
        notFound ? 404 : 409,
      );
    }

    // --- On-call roster (engineering) management, session-gated. Rotation order
    // = responders' sort_order; changes regenerate future base shifts. ---
    if (request.method === "POST" && url.pathname === "/api/oncall/responders/sync") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const res = await syncRosterFromEngineering(env);
      if (res.reason) return json(res, 400);
      if (res.added.length) {
        await recordAudit(env, { actor: `web:${session.user_id}`, action: "oncall.responders.sync", detail: { added: res.added } });
      }
      return json(res);
    }
    if (request.method === "POST" && url.pathname === "/api/oncall/responders") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      const id = typeof body?.id === "string" ? body.id.trim() : "";
      if (!id) return json({ error: "id_required" }, 400);
      try {
        const r = await addResponder(env, {
          id,
          name: typeof body?.name === "string" ? body.name : undefined,
          phone: typeof body?.phone === "string" ? body.phone : null,
        });
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "oncall.responder.add",
          target_type: "user",
          target_id: r.id,
          detail: { name: r.name },
        });
        return json(r, 201);
      } catch (e) {
        return json({ error: String((e as Error).message) }, 400);
      }
    }
    if (request.method === "POST" && url.pathname === "/api/oncall/responders/reorder") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      const ids = Array.isArray(body?.ids) ? (body.ids as unknown[]).filter((x): x is string => typeof x === "string") : [];
      const responders = await reorderResponders(env, ids);
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "oncall.responders.reorder",
        detail: { order: responders.map((x) => x.id) },
      });
      return json({ responders });
    }
    const responderMatch = url.pathname.match(/^\/api\/oncall\/responders\/([^/]+)$/);
    if (responderMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const id = decodeURIComponent(responderMatch[1]);
      if (request.method === "PATCH") {
        const body = await readJson(request);
        const edit = {
          name: typeof body?.name === "string" ? body.name : undefined,
          phone: body?.phone === null ? null : typeof body?.phone === "string" ? body.phone : undefined,
          active: typeof body?.active === "boolean" ? body.active : undefined,
        };
        const r = await updateResponder(env, id, edit);
        if (!r) return json({ error: "not_found" }, 404);
        // Audit only what was applied, not every key that was sent.
        const changed: Record<string, unknown> = Object.fromEntries(Object.entries(edit).filter(([, v]) => v !== undefined));
        // A phone number is personal: record that it changed, not the number.
        if ("phone" in changed) changed.phone = changed.phone === null ? "cleared" : "changed";
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "oncall.responder.update",
          target_type: "user",
          target_id: id,
          detail: changed,
        });
        return json(r);
      }
      if (request.method === "DELETE") {
        const res = await removeResponder(env, id);
        if (res.removed) {
          await recordAudit(env, { actor: `web:${session.user_id}`, action: "oncall.responder.remove", target_type: "user", target_id: id });
          return json({ ok: true });
        }
        return json({ error: res.reason ?? "failed" }, res.reason === "not_found" ? 404 : 409);
      }
    }

    if (request.method === "POST" && url.pathname === "/api/oncall/overrides") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      const responder = typeof body?.responder === "string" ? body.responder.trim() : "";
      const startsAt = typeof body?.starts_at === "string" ? body.starts_at : "";
      const endsAt = typeof body?.ends_at === "string" ? body.ends_at : "";
      if (!responder || !startsAt || !endsAt) {
        return json({ error: "responder_starts_ends_required" }, 400);
      }
      if (Number.isNaN(Date.parse(startsAt)) || Number.isNaN(Date.parse(endsAt))) {
        return json({ error: "invalid_dates" }, 400);
      }
      if (Date.parse(endsAt) <= Date.parse(startsAt)) {
        return json({ error: "end_before_start" }, 400);
      }
      const known = await new D1Db(env.DB).get<{ id: string; active: number }>(
        "SELECT id, active FROM oncall_responders WHERE id = ?",
        [responder],
      );
      if (!known) return json({ error: "unknown_responder" }, 400);
      if (known.active !== 1) return json({ error: "inactive_responder" }, 400);
      const id = await setOverride(env, responder, startsAt, endsAt);
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "oncall.override.set",
        target_type: "user",
        target_id: responder,
        detail: { shift_id: id, starts_at: new Date(startsAt).toISOString(), ends_at: new Date(endsAt).toISOString() },
      });
      return json({ id }, 201);
    }

    // --- Scheduled maintenance (session-gated). See ROADMAP "Scheduled maintenance". ---
    if (request.method === "GET" && url.pathname === "/api/maintenance") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      return json({ windows: await listMaintenance(env) });
    }

    if (request.method === "POST" && url.pathname === "/api/maintenance") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      const title = typeof body?.title === "string" ? body.title.trim() : "";
      const startsAt = typeof body?.starts_at === "string" ? body.starts_at : "";
      const endsAt = typeof body?.ends_at === "string" ? body.ends_at : "";
      if (!title || !startsAt || !endsAt) {
        return json({ error: "title_starts_ends_required" }, 400);
      }
      if (title.length > 200) return json({ error: "title_too_long" }, 400);
      if (Number.isNaN(Date.parse(startsAt)) || Number.isNaN(Date.parse(endsAt))) {
        return json({ error: "invalid_dates" }, 400);
      }
      if (Date.parse(endsAt) <= Date.parse(startsAt)) {
        return json({ error: "end_before_start" }, 400);
      }
      if (Date.parse(endsAt) <= Date.now()) {
        return json({ error: "already_ended" }, 400);
      }
      // Bounds: a window nobody can read or that outlives the plan is a mistake.
      if (Date.parse(endsAt) - Date.parse(startsAt) > MAINT_MAX_MS) return json({ error: "window_too_long" }, 400);
      if (typeof body?.body === "string" && body.body.length > MAINT_BODY_MAX) return json({ error: "body_too_long" }, 400);
      if (given(body?.regions) && !(Array.isArray(body?.regions) && (body.regions as unknown[]).every((r) => isRegionId(r)))) {
        return json({ error: "invalid_regions" }, 400);
      }
      // A string or a non-string entry used to be dropped silently, saving a window on no component (#410).
      if (given(body?.components) && !(Array.isArray(body?.components) && (body.components as unknown[]).every((c) => typeof c === "string"))) {
        return json({ error: "invalid_components" }, 400);
      }
      const requested = Array.isArray(body?.components) ? (body.components as string[]) : [];
      const components = [...new Set(requested)];
      if (components.length > 20) return json({ error: "too_many_components" }, 400);
      if (components.length > 0) {
        // Only real components: an unknown id used to be accepted and then did nothing.
        const known = new Set((await new InternalStatusSink(new D1Db(env.DB)).listComponents()).map((c) => c.id));
        if (components.some((c) => !known.has(c))) return json({ error: "unknown_component" }, 400);
      }
      const w = await scheduleMaintenance(env, {
        title,
        body: typeof body?.body === "string" ? body.body : undefined,
        components,
        regions: parseRegions(body?.regions),
        starts_at: startsAt,
        ends_at: endsAt,
      });
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "maintenance.schedule",
        target_type: "maintenance",
        target_id: w.id,
        detail: { title, components: w.components, regions: w.regions, starts_at: w.starts_at, ends_at: w.ends_at },
      });
      return json(w, 201);
    }

    const maintCancelMatch = url.pathname.match(/^\/api\/maintenance\/([^/]+)\/cancel$/);
    if (request.method === "POST" && maintCancelMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const windowId = decodeURIComponent(maintCancelMatch[1]);
      const ok = await cancelMaintenance(env, windowId);
      if (!ok) return json({ error: "not_found" }, 404);
      await recordAudit(env, { actor: `web:${session.user_id}`, action: "maintenance.cancel", target_type: "maintenance", target_id: windowId });
      return json({ ok: true });
    }

    // --- Incident management (write), gated behind a Slack session. ---
    // These reuse the SAME Incident DO command path as Slack (declareIncident /
    // postIncidentUpdate / resolveIncident), so web and Slack never diverge.
    if (request.method === "POST" && url.pathname === "/api/incidents") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      // A name that is only a drill tag ("[E2E]") is no name at all (#347).
      if (!name || isBareDrillTag(name)) return json({ error: "name_required" }, 400);
      // Same limits and strictness as the MCP and practice routes (#312): a
      // bad value is refused, not dropped on the way to a default.
      if (name.length > WEB_NAME_MAX) return tooLong("name", WEB_NAME_MAX);
      if (given(body?.body) && typeof body?.body !== "string") return json({ error: "invalid_body" }, 400);
      const note = typeof body?.body === "string" ? body.body : undefined;
      if (note && note.trim().length > WEB_TEXT_MAX) return tooLong("body", WEB_TEXT_MAX);
      if (given(body?.severity) && !isIncidentSeverity(body?.severity)) return json({ error: "invalid_severity" }, 400);
      if (given(body?.routing_path) && !isRoutingPath(body?.routing_path)) return json({ error: "invalid_routing_path" }, 400);
      if (given(body?.regions) && !(Array.isArray(body?.regions) && (body.regions as unknown[]).every((r) => isRegionId(r)))) {
        return json({ error: "invalid_regions" }, 400);
      }
      const severity = isIncidentSeverity(body?.severity) ? body.severity : undefined;
      const routingPath = isRoutingPath(body?.routing_path) ? body.routing_path : undefined;
      const regions = parseRegions(body?.regions);
      let components: string[];
      try {
        components = await parseComponentIds(env, body?.components, true);
      } catch (e) {
        return json({ error: "invalid_components", message: (e as Error).message }, 400);
      }
      // {drill: true} starts a drill (#317); {page: true} with it also pages the drill on-call.
      if (given(body?.drill) && typeof body?.drill !== "boolean") return json({ error: "invalid_drill" }, 400);
      if (given(body?.page) && typeof body?.page !== "boolean") return json({ error: "invalid_page" }, 400);
      const drill = body?.drill === true;
      if (body?.page === true && !drill) return json({ error: "page_needs_drill", message: "Only a drill can page the drill on-call." }, 400);
      const result = await declareIncident(env, name, note, severity, routingPath, {
        declaredBy: session.user_id,
        regions,
        dedupe: true,
        drill,
      });
      // Same title declared moments ago and still open: say so instead of
      // opening a second incident (#147). The form stays open, so a different
      // title declares a separate one.
      if (result.duplicate) {
        const msg = `${result.incidentId} with this title was declared ${agoText(result.duplicate.declaredAgoMs)}, so no second incident was opened. Use a different title to declare a separate one.`;
        return json({ error: "duplicate", message: msg, incidentId: result.incidentId }, 409);
      }
      if (components.length > 0) {
        await env.DB.prepare("UPDATE incidents SET components = ? WHERE id = ?").bind(JSON.stringify(components), result.incidentId).run();
        await refreshCardQuietly(env, result.incidentId);
      }
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.declare",
        target_type: "incident",
        target_id: result.incidentId,
        detail: { name, severity: severity ?? null, routing_path: routingPath ?? null, regions, components, ...(drill ? { drill: true } : {}) },
      });
      if (drill && body?.page === true) {
        const { pageDrillOnCall } = await import("./incidents/drillPage");
        const page = await pageDrillOnCall(env, result.incidentId, `web:${session.user_id}`);
        return json({ ...result, drill_page: page.result }, 201);
      }
      return json(result, 201);
    }

    // POST /api/incidents/:id/drill/page — page the drill on-call for a drill (#317).
    const drillPageMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/drill\/page$/);
    if (request.method === "POST" && drillPageMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const { pageDrillOnCall, drillPageText } = await import("./incidents/drillPage");
      const outcome = await pageDrillOnCall(env, decodeURIComponent(drillPageMatch[1]), `web:${session.user_id}`);
      if (outcome.result === "paged") return json({ ok: true, alert_id: outcome.alertId, target: outcome.target }, 201);
      if (outcome.result === "not_found") return json({ error: "not_found" }, 404);
      return json({ error: outcome.result, message: drillPageText(outcome).replace(/^:test_tube: /, "") }, 409);
    }

    // PUT /api/incidents/:id/regions {regions: ["au", …]} — [] = all regions.
    const regionsMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/regions$/);
    if (request.method === "PUT" && regionsMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      if (!Array.isArray(body?.regions) || !(body.regions as unknown[]).every((r) => isRegionId(r))) {
        return json({ error: "invalid_regions" }, 400);
      }
      const id = decodeURIComponent(regionsMatch[1]);
      const regions = parseRegions(body.regions);
      // Open incidents only, like severity, route and components (#312).
      const current = await env.DB.prepare("SELECT status FROM incidents WHERE id = ?").bind(id).first<{ status: string }>();
      if (current?.status === "resolved") return json({ error: "resolved" }, 409);
      const ok = await setIncidentRegions(env, id, regions, session.user_id);
      if (ok) {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "incident.regions.set",
          target_type: "incident",
          target_id: id,
          detail: { regions },
        });
      }
      return ok ? json({ ok: true, regions }) : json({ error: "not_found" }, 404);
    }
    // PUT /api/incidents/:id/components {components: ["cmp_…"]} — [] = none marked (#231). Open incidents only.
    const componentsMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/components$/);
    if (request.method === "PUT" && componentsMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      let components: string[];
      try {
        components = await parseComponentIds(env, body?.components, true);
      } catch (e) {
        return json({ error: "invalid_components", message: (e as Error).message }, 400);
      }
      const id = decodeURIComponent(componentsMatch[1]);
      const outcome = await setIncidentComponents(env, id, components);
      if (outcome === "not_found") return json({ error: "not_found" }, 404);
      if (outcome === "resolved") return json({ error: "resolved" }, 409);
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.components.set",
        target_type: "incident",
        target_id: id,
        detail: { components },
      });
      return json({ ok: true, components });
    }
    // POST /api/incidents/:id/roles {role} — the signed-in person claims (or takes over) a role,
    // same as the Slack claim buttons.
    const rolesMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/roles$/);
    if (request.method === "POST" && rolesMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      const role = body?.role;
      if (role !== "engineering_lead" && role !== "customer_support_lead") return json({ error: "invalid_role" }, 400);
      const id = decodeURIComponent(rolesMatch[1]);
      const chan = await env.DB.prepare("SELECT channel FROM incident_channels WHERE incident_id = ?").bind(id).first<{ channel: string }>();
      const exists = await env.DB.prepare("SELECT 1 AS x FROM incidents WHERE id = ?").bind(id).first();
      if (!exists) return json({ error: "not_found" }, 404);
      const { claimRole } = await import("./roles/service");
      const outcome = await claimRole(env, id, chan?.channel ?? "", role, session.user_id);
      if (outcome.kind === "resolved") return json({ error: "resolved" }, 409);
      if (outcome.kind === "not_applicable") return json({ error: "not_applicable" }, 400);
      if (outcome.kind !== "unchanged") {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "incident.role.claim",
          target_type: "incident",
          target_id: id,
          detail: { role, outcome: outcome.kind },
        });
      }
      return json({ ok: true, outcome: outcome.kind });
    }
    // PUT /api/incidents/:id/routing {routing_path} — switch route (#202).
    const routingMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/routing$/);
    if (request.method === "PUT" && routingMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      if (!isRoutingPath(body?.routing_path)) return json({ error: "invalid_routing_path" }, 400);
      const id = decodeURIComponent(routingMatch[1]);
      const { setRoutingPath } = await import("./incidents/routing");
      const outcome = await setRoutingPath(env, id, body.routing_path, `web:${session.user_id}`);
      if (outcome === "not_found") return json({ error: "not_found" }, 404);
      if (outcome === "resolved") return json({ error: "resolved" }, 409);
      if (outcome === "full_required") {
        const { FULL_RESPONSE_REQUIRED } = await import("./status/types");
        return json({ error: "full_response_required", message: FULL_RESPONSE_REQUIRED }, 409);
      }
      if (outcome === "changed") {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "incident.route.set",
          target_type: "incident",
          target_id: id,
          detail: { routing_path: body.routing_path },
        });
      }
      return json({ ok: true, routing_path: body.routing_path });
    }
    const severityMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/severity$/);
    if (request.method === "PUT" && severityMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      if (!isIncidentSeverity(body?.severity)) {
        return json({ error: "invalid_severity" }, 400);
      }
      const outcome = await setSeverity(env, decodeURIComponent(severityMatch[1]), body.severity, session.user_id);
      if (outcome === "resolved") return json({ error: "resolved" }, 409);
      if (outcome === "changed") {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "incident.severity.set",
          target_type: "incident",
          target_id: decodeURIComponent(severityMatch[1]),
          detail: { severity: body.severity },
        });
      }
      return outcome === "not_found" ? json({ error: "not_found" }, 404) : json({ ok: true });
    }

    const updateMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/updates$/);
    if (request.method === "POST" && updateMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      const text = typeof body?.body === "string" ? body.body.trim() : "";
      if (!text) return json({ error: "body_required" }, 400);
      if (text.length > WEB_TEXT_MAX) return tooLong("body", WEB_TEXT_MAX);
      // An unknown status is refused, not posted as a plain update (#312).
      if (given(body?.status) && !isIncidentStatus(body?.status)) return json({ error: "invalid_status" }, 400);
      const status = isIncidentStatus(body?.status) ? body.status : undefined;
      // Resolving is a two-person sign-off (invariant 5): an update can't do it.
      if (status === "resolved") {
        return json({ error: "use_resolve_request", message: "Request resolve instead; a different person confirms it." }, 400);
      }
      if (!(await incidentExists(env, decodeURIComponent(updateMatch[1])))) {
        return json({ error: "not_found" }, 404);
      }
      // Name the signed-in person, exactly as the Slack paths do (#311):
      // "<@U>: text" for a plain update, "... by <@U>: text" for a status change.
      const by = `<@${session.user_id}>`;
      const posted = status
        ? await postIncidentUpdate(env, decodeURIComponent(updateMatch[1]), text, status, { by })
        : await postIncidentUpdate(env, decodeURIComponent(updateMatch[1]), `${by}: ${text}`);
      if (!posted) {
        return json({ error: "resolved" }, 409);
      }
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.update.post",
        target_type: "incident",
        target_id: decodeURIComponent(updateMatch[1]),
        detail: { status: status ?? null },
      });
      return json({ ok: true });
    }

    const resolveMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/resolve$/);
    if (request.method === "POST" && resolveMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      if (given(body?.body) && typeof body?.body !== "string") return json({ error: "invalid_body" }, 400);
      const note = typeof body?.body === "string" ? body.body : undefined;
      if (note && note.trim().length > WEB_TEXT_MAX) return tooLong("body", WEB_TEXT_MAX);
      const incidentId = decodeURIComponent(resolveMatch[1]);
      if (!(await incidentExists(env, incidentId))) return json({ error: "not_found" }, 404);
      // Joint sign-off: this REQUESTS resolution; a different person confirms.
      const channel = await incidentChannel(env, incidentId);
      const req = await requestResolve(
        env,
        incidentId,
        channel ?? "",
        `web:${session.user_id}`,
        note,
      );
      if (!req) return json({ error: "resolved" }, 409);
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.resolve.request",
        target_type: "incident",
        target_id: incidentId,
      });
      return json(req);
    }

    const resolveConfirmMatch = url.pathname.match(
      /^\/api\/incidents\/([^/]+)\/resolve\/confirm$/,
    );
    if (request.method === "POST" && resolveConfirmMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const outcome = await confirmResolve(
        env,
        decodeURIComponent(resolveConfirmMatch[1]),
        `web:${session.user_id}`,
      );
      if (!outcome.ok) {
        const status = outcome.reason === "same_person" ? 409 : 404;
        return json({ error: outcome.reason }, status);
      }
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.resolve.confirm",
        target_type: "incident",
        target_id: decodeURIComponent(resolveConfirmMatch[1]),
      });
      return json({ ok: true });
    }

    // --- Jira: create-from-incident + link-existing (session-gated). ---
    const jiraCreateMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/jira$/);
    if (request.method === "POST" && jiraCreateMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const incidentId = decodeURIComponent(jiraCreateMatch[1]);
      const outcome = await createJiraForIncident(env, incidentId, `web:${session.user_id}`);
      if (outcome.result === "not_found") return json({ error: "not_found" }, 404);
      if (outcome.result === "unconfigured") return json({ error: "jira_unconfigured" }, 409);
      if (outcome.result === "drill") return json({ error: "drill", message: "Drills never create Jira issues." }, 409);
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.jira.create",
        target_type: "incident",
        target_id: incidentId,
        detail: { key: outcome.link.external_key },
      });
      return json(outcome.link, 201);
    }

    const jiraLinkMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/jira\/link$/);
    if (request.method === "POST" && jiraLinkMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const incidentId = decodeURIComponent(jiraLinkMatch[1]);
      const body = await readJson(request);
      const key = typeof body?.key === "string" ? body.key : "";
      const outcome = await linkExistingJira(env, incidentId, key, `web:${session.user_id}`);
      if (outcome.result === "not_found") return json({ error: "not_found" }, 404);
      if (outcome.result === "invalid_key") return json({ error: "invalid_key" }, 400);
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "incident.jira.link",
        target_type: "incident",
        target_id: incidentId,
        detail: { key: outcome.link.external_key },
      });
      return json(outcome.link, 201);
    }

    // --- Reporting (session-gated). GET /api/reports?period=7d|30d|90d|all&format=csv ---
    if (request.method === "GET" && url.pathname === "/api/reports") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      // Only a known period reaches the report and the CSV file name header (#396).
      const period = normalizePeriod(url.searchParams.get("period"));
      const { from, to } = periodWindow(period);
      const report = await buildReport(new D1Db(env.DB), from, to);
      if (url.searchParams.get("format") === "csv") {
        return new Response(reportToCsv(report), {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="incident-report-${period}.csv"`,
          },
        });
      }
      return json(report);
    }

    // --- Cmd+K "Ask" (session-gated): a question answered via the MCP read
    // tools. POST /api/ask {question} ---
    if (request.method === "POST" && url.pathname === "/api/ask") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const body = await readJson(request);
      const question = typeof body?.question === "string" ? body.question : "";
      const { askQuestion } = await import("./ask/service");
      const out = await askQuestion(env, question, `web:${session.user_id}`);
      if (out.ok) return json(out);
      const status = out.error === "not_configured" ? 503 : out.error === "model_failed" ? 502 : 400;
      return json(out, status);
    }

    // --- Audit log (session-gated). GET /api/audit?target=<id>&limit=<n> ---
    if (request.method === "GET" && url.pathname === "/api/audit") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const targetId = url.searchParams.get("target") ?? undefined;
      const limitRaw = Number(url.searchParams.get("limit"));
      // Whole numbers only: a fractional LIMIT makes D1 throw (#312). listAudit caps it at 500.
      const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.floor(limitRaw) : undefined;
      const entries = await listAudit(env, { targetId, limit });
      return json({ entries });
    }

    // --- Severity definitions (#383): what each tier means for this team.
    // Any signed-in member can read and edit them; edits are audited and never
    // touch existing incidents. ---
    if (url.pathname === "/api/severity-definitions" && (request.method === "GET" || request.method === "PUT")) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      if (request.method === "GET") return json(severityDefinitionsView());
      const parsed = parseDefinitionEdits(await readJson(request));
      if ("error" in parsed) return json({ error: parsed.error }, 400);
      const actor = `web:${session.user_id}`;
      const changed = await saveSeverityDefinitions(env, parsed.edits, actor);
      for (const c of changed) {
        await recordAudit(env, {
          actor,
          action: "severity_definition.update",
          target_type: "severity",
          target_id: c.severity,
          detail: { short: c.short, full: c.full, before_short: c.before.short, before_full: c.before.full },
        });
      }
      return json(severityDefinitionsView());
    }

    // --- Decision flow (session-gated). Static, hard-coded LOKE criteria. ---
    if (request.method === "GET" && url.pathname === "/api/decision-flow") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      return json(buildDecisionFlow());
    }
    if (request.method === "GET" && url.pathname === "/api/insights") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const period = url.searchParams.get("period") ?? "90d";
      const { from, to } = periodWindow(period);
      return json(await buildInsights(new D1Db(env.DB), from, to));
    }

    // --- Follow-ups: cross-incident action items (session-gated). GET /api/followups?open=0|1 ---
    if (request.method === "GET" && url.pathname === "/api/followups") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const onlyOpen = url.searchParams.get("open") !== "0";
      return json({ followups: await listFollowUps(new D1Db(env.DB), onlyOpen) });
    }

    // --- Incident history (session-gated). GET /api/history?severity=&routing_path= ---
    if (request.method === "GET" && url.pathname === "/api/history") {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const sevParam = url.searchParams.get("severity");
      const pathParam = url.searchParams.get("routing_path");
      return json({
        incidents: await listIncidentHistory(new D1Db(env.DB), {
          severity: isIncidentSeverity(sevParam) ? sevParam : undefined,
          routing_path: isRoutingPath(pathParam) ? pathParam : undefined,
        }),
      });
    }
    // --- Post-incident flow: read-only view of the FIXED checklist for an
    // incident (derived from incident status + post-mortem + action items).
    // GET /api/incidents/:id/post-incident-flow (session-gated). ---
    const pifMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/post-incident-flow$/);
    if (request.method === "GET" && pifMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const incidentId = decodeURIComponent(pifMatch[1]);
      const db = new D1Db(env.DB);
      const incident = await db.get<{ status: IncidentStatus }>(
        "SELECT status FROM incidents WHERE id = ?",
        [incidentId],
      );
      if (!incident) return json({ error: "not_found" }, 404);
      return json(await buildPostIncidentFlow(db, incidentId, incident.status, { trackerConfigured: buildIssueTracker(env) !== null }));
    }

    const pmMatch = url.pathname.match(/^\/api\/incidents\/([^/]+)\/postmortem$/);
    if (pmMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const incidentId = decodeURIComponent(pmMatch[1]);
      const store = new PostmortemStore(new D1Db(env.DB));

      if (request.method === "GET") {
        const pm = await store.get(incidentId);
        return pm ? json(pm) : json({ error: "not_found" }, 404);
      }
      // POST => (re)generate the AI draft from the timeline.
      if (request.method === "POST") {
        const pm = await generatePostmortemDraft(env, incidentId);
        return pm ? json(pm) : json({ error: "incident_not_found" }, 404);
      }
      // PUT => save human edits.
      if (request.method === "PUT") {
        const b = await readJson(request);
        // Unknown incident: 404, not an FK failure that surfaces as an HTML 500.
        const known = await new D1Db(env.DB).get("SELECT id FROM incidents WHERE id = ?", [incidentId]);
        if (!known) return json({ error: "not_found" }, 404);
        // A published post-mortem is final; saving silently did nothing before.
        if ((await store.get(incidentId))?.status === "published") return json({ error: "already_published" }, 409);
        const fields = [b?.summary, b?.impact, b?.root_cause, b?.contributing_factors];
        const items = Array.isArray(b?.action_items) ? (b.action_items as unknown[]) : [];
        if (
          fields.some((f) => typeof f === "string" && f.length > PM_FIELD_MAX) ||
          items.length > PM_ITEMS_MAX ||
          items.some((x) => (pmItem(x)?.description.length ?? 0) > PM_ITEM_MAX)
        ) {
          return json({ error: "too_long" }, 400);
        }
        const pm = await store.saveDraft(incidentId, {
          summary: str(b?.summary),
          impact: str(b?.impact),
          root_cause: str(b?.root_cause),
          contributing_factors: str(b?.contributing_factors),
          // Strings, or {id, description} so a reworded item keeps its owner/due (#291).
          action_items: items.map(pmItem).filter((x) => x !== null),
        });
        await recordAudit(env, { actor: `web:${session.user_id}`, action: "postmortem.save", target_type: "incident", target_id: incidentId });
        return json(pm);
      }
    }

    const pmPublishMatch = url.pathname.match(
      /^\/api\/incidents\/([^/]+)\/postmortem\/publish$/,
    );
    if (request.method === "POST" && pmPublishMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const incidentId = decodeURIComponent(pmPublishMatch[1]);
      const db = new D1Db(env.DB);
      const row = await db.get<{ status: string; pm_status: string | null }>(
        `SELECT i.status AS status,
                (SELECT p.status FROM postmortems p WHERE p.incident_id = i.id) AS pm_status
           FROM incidents i WHERE i.id = ?`,
        [incidentId],
      );
      if (!row || !row.pm_status) return json({ error: "not_found" }, 404);
      if (row.status !== "resolved") return json({ error: "not_resolved" }, 409);
      // Publishing again (a second person, a retry, a double click) changes
      // nothing: no new published time, audit entry or action-item export (#308).
      if (row.pm_status === "published") return json({ ok: true, already_published: true });
      const store = new PostmortemStore(db);
      await store.publish(incidentId);
      await recordAudit(env, {
        actor: `web:${session.user_id}`,
        action: "postmortem.publish",
        target_type: "incident",
        target_id: incidentId,
      });
      // Tell the channel: the "publish this draft?" prompt in Slack is rewritten
      // (also one already answered "Keep as draft"), or a note is posted (#308).
      try {
        const { announceWebPublish } = await import("./incidents/suggestions");
        await announceWebPublish(env, incidentId, `web:${session.user_id}`);
      } catch {
        /* non-fatal */
      }
      // Export action items to Jira on publish (best-effort; no-op if unconfigured).
      ctx.waitUntil(
        (async () => {
          try {
            const { exportActionItemsToJira } = await import("./postmortem/jiraExport");
            await exportActionItemsToJira(env, incidentId);
          } catch {
            /* non-fatal */
          }
        })(),
      );
      return json({ ok: true });
    }

    const aiMatch = url.pathname.match(
      /^\/api\/postmortem-action-items\/([^/]+)$/,
    );
    if (request.method === "POST" && aiMatch) {
      const session = await getSession(request, env);
      if (!session) return json({ error: "unauthorized" }, 401);
      const b = await readJson(request);
      const store = new PostmortemStore(new D1Db(env.DB));
      const itemId = decodeURIComponent(aiMatch[1]);
      // Owner and due date (#275): only the keys sent change; null clears.
      const patch: { owner?: string | null; owner_slack_id?: string | null; due_at?: string | null } = {};
      if (b && "owner_slack_id" in b) {
        const v = b.owner_slack_id;
        if (v !== null && !(typeof v === "string" && /^[UW][A-Z0-9]{2,20}$/.test(v))) return json({ error: "bad_owner" }, 400);
        patch.owner_slack_id = v as string | null;
      }
      if (b && "owner" in b) {
        const v = b.owner;
        if (v !== null && !(typeof v === "string" && v.length <= 100)) return json({ error: "bad_owner" }, 400);
        patch.owner = v as string | null;
      }
      if (b && "due_at" in b) {
        const v = b.due_at;
        if (v !== null && !(typeof v === "string" && !Number.isNaN(Date.parse(v)))) return json({ error: "bad_due_at" }, 400);
        patch.due_at = v === null ? null : new Date(v as string).toISOString();
      }
      // An unknown item is a 404 whatever is being changed (#391): done,
      // a bare POST, or owner/due. Checked once, before anything is written.
      if (!(await store.actionItemExists(itemId))) return json({ error: "not_found" }, 404);
      if (b && typeof b.done === "boolean") await store.setActionItemDone(itemId, b.done);
      else if (!Object.keys(patch).length) await store.setActionItemDone(itemId, false); // legacy: bare POST reopened
      if (Object.keys(patch).length) await store.setActionItemOwnerDue(itemId, patch);
      // A bare POST reopens the item (legacy), so it is audited as done: false.
      const done = b && typeof b.done === "boolean" ? b.done : Object.keys(patch).length ? undefined : false;
      const changed = { ...patch, ...(done === undefined ? {} : { done }) };
      if (Object.keys(changed).length) {
        await recordAudit(env, {
          actor: `web:${session.user_id}`,
          action: "postmortem.action_item.update",
          target_type: "action_item",
          target_id: itemId,
          detail: changed,
        });
      }
      return json({ ok: true });
    }

    // --- Static SPA assets (built from web/ into ../public). ---
    // The SPA calls /api/status; a 401 there drives it to render the login screen.
    // ASSETS with not_found_handling:"single-page-application" serves index.html
    // for unknown paths so client routing works.
    // Legacy dashboard deep link (older Slack messages): /?incident=INC-n → /incidents/INC-n.
    if (request.method === "GET") {
      const legacy = legacyDashboardRedirect(url);
      if (legacy) return Response.redirect(legacy, 301);
    }

    // The worker owns /api/*: a path no route above matched is a JSON 404,
    // never the SPA's index.html (which ASSETS would serve with a 200) (#398).
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return json({ error: "not_found" }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return json({ error: "not_found" }, 404);
  },

  async scheduled(
    event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    configureSeverityScheme(env);
    ctx.waitUntil(runOncallScheduled(event, env));
  },
} satisfies ExportedHandler<Env>;
