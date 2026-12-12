/// <reference types="@cloudflare/workers-types" />
// Post-mortem generation service. Loads an incident's timeline from D1, asks the
// summarizer for a structured draft, and persists it via PostmortemStore.
// Shared by the resolve auto-draft hook and the "regenerate" API route.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { Incident, IncidentUpdate } from "../status/types";
import { isIncidentSeverity, isRoutingPath, responseLabel } from "../status/types";
import { PostmortemStore } from "./store";
import type { ActionItem, ActionItemInput, PostmortemDraft, PostmortemWithItems } from "./types";
import type { Summarizer, TimelineEntry } from "../clients/openai";
import { OpenAiSummarizer } from "../clients/openai";
import { smartModel } from "../ai/models";
import { FakeSummarizer } from "../clients/fakeOpenai";
import { listIncidentMessages } from "../incidents/messages";
import { loadIncidentMaintenance } from "../maintenance/overlap";
import { buildClient, setClientOverride } from "../clients/deps";

// Test seam mirroring the DO's: tests register a fake summarizer here so the
// service never calls OpenAI. Bypass mode also uses a fake.
export function __setPostmortemSummarizer(f: ((env: Env) => Summarizer) | undefined): void {
  setClientOverride("postmortemSummarizer", f);
}

export function buildPostmortemSummarizer(env: Env): Summarizer {
  return buildClient<Summarizer>("postmortemSummarizer", env, {
    fake: () => new FakeSummarizer(),
    real: () => new OpenAiSummarizer(env.OPENAI_API_KEY, smartModel(env)),
  });
}

/**
 * (Re)generate the post-mortem draft for an incident from its timeline.
 * Returns null if the incident does not exist. No-op overwrite if the
 * post-mortem is already published (PostmortemStore enforces this).
 *
 * `keepExisting` is for the automatic draft on resolve (#292): a draft someone
 * already started is kept. Only fields still empty are filled, and generated
 * action items are added after the existing ones unless the same text is
 * already there.
 *
 * `keepItems` is for the explicit "Regenerate" button (#429): the text fields
 * are rewritten from the timeline, but follow-ups people already have (owner,
 * due date, done) are kept, and new ones are appended unless already there.
 * The model's own earlier suggestions that nobody touched are replaced, not
 * kept, so the list doesn't grow with reworded copies on each click (#436).
 */
export async function generatePostmortemDraft(
  env: Env,
  incidentId: string,
  opts: { keepExisting?: boolean; keepItems?: boolean } = {},
): Promise<PostmortemWithItems | null> {
  const db = new D1Db(env.DB);
  const incident = await db.get<Incident>(
    "SELECT * FROM incidents WHERE id = ?",
    [incidentId],
  );
  if (!incident) return null;

  const updates = await db.all<IncidentUpdate>(
    "SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY created_at",
    [incidentId],
  );
  // Full conversation transcript (migration 0020) — human + bot messages. Folding
  // it into the draft input gives the summarizer the WHOLE conversation, not just
  // the structured status updates (report fidelity — pain point #2).
  const messages = await listIncidentMessages(db, incidentId);
  // Planned maintenance that overlapped the incident (#286), so the draft can
  // say whether this started during planned work without relying on chat.
  const windows = await loadIncidentMaintenance(env, incident as Incident & { regions?: string; components?: string });
  const maintenance: TimelineEntry[] = windows.flatMap((w) => [
    {
      body: `Planned maintenance window "${w.title}" started (scheduled to end ${w.ends_at}).`,
      status: "maintenance",
      created_at: w.starts_at,
    },
    ...(w.in_progress
      ? []
      : [{ body: `Planned maintenance window "${w.title}" ended.`, status: "maintenance", created_at: w.ends_at }]),
  ]);
  // The declare itself (#388): when, at what severity and by whom, so the draft
  // dates the incident from the declare instead of the first later message.
  const declared = await declaredEntry(db, incident);
  const timeline: TimelineEntry[] = [
    declared,
    ...maintenance,
    ...updates.map((u) => ({ body: u.body, status: u.status, created_at: u.created_at })),
    ...messages.map((m) => ({
      body: m.kind === "human" ? `${m.slack_user_id ?? "someone"}: ${m.text}` : m.text,
      status: m.kind === "human" ? "message" : "bot",
      created_at: m.ts || m.created_at,
    })),
  ].sort((a, b) => a.created_at.localeCompare(b.created_at));

  const fields = await buildPostmortemSummarizer(env).draftPostmortem(
    incident.name,
    timeline,
  );

  const store = new PostmortemStore(db);
  const fresh: PostmortemDraft = {
    summary: fields.summary,
    impact: fields.impact,
    root_cause: fields.root_cause,
    contributing_factors: fields.contributing_factors,
    // Marked as the model's, so a later Regenerate can replace them (#436).
    action_items: fields.action_items.map((description) => ({ description, source: "ai" as const })),
  };
  // Read the existing draft only now, after the slow model call, so an edit
  // saved while the model was thinking is kept too.
  const existing = opts.keepExisting || opts.keepItems ? await store.get(incidentId) : null;
  return store.saveDraft(
    incidentId,
    existing ? mergeIntoExisting(existing, fresh, { rewriteText: !opts.keepExisting }) : fresh,
  );
}

/**
 * "Incident declared by <@U1> as SEV2 (Full response)." at `created_at`.
 * Severity and route come from the declare's audit row (what it was declared
 * as, before any later change), else from the incident as it is now.
 * Placed first in the timeline input; the stable sort keeps it ahead of
 * anything stamped at the same moment.
 */
export async function declaredEntry(db: D1Db, incident: Incident): Promise<TimelineEntry> {
  const row = await db
    .get<{ actor: string; detail: string | null }>(
      "SELECT actor, detail FROM audit_log WHERE action = 'incident.declare' AND target_type = 'incident' AND target_id = ? ORDER BY at ASC LIMIT 1",
      [incident.id],
    )
    .catch(() => null);
  let detail: Record<string, unknown> = {};
  try {
    detail = row?.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : {};
  } catch {
    detail = {};
  }
  // A declare with no severity/route chosen used the defaults (SEV2, internal).
  const severity = isIncidentSeverity(detail.severity) ? detail.severity : row ? "sev2" : incident.severity;
  const route = isRoutingPath(detail.routing_path) ? detail.routing_path : row ? "internal" : incident.routing_path;
  const who = row ? declarerLabel(row.actor) : null;
  return {
    body: `Incident declared${who ? ` by ${who}` : ""} as ${severity.toUpperCase()} (${responseLabel(route, severity)}).`,
    status: "declared",
    created_at: incident.created_at,
  };
}

/** Audit actor → how the timeline names people: Slack users as mentions. */
function declarerLabel(actor: string): string | null {
  const m = actor.match(/^(?:web|slack):(.+)$/);
  if (m) return m[1] === "unknown" ? null : `<@${m[1]}>`;
  const viaClaude = actor.match(/^claude:([UW][A-Z0-9]+)$/);
  if (viaClaude) return `<@${viaClaude[1]}> (via Claude)`;
  const mcp = actor.match(/^mcp:(.+)$/);
  if (mcp) return `${mcp[1]} (agent)`;
  const practice = actor.match(/^practice:(.+)$/);
  if (practice) return `the ${practice[1]} practice persona`;
  if (actor === "system" || actor.startsWith("system:")) return "the system";
  return actor || null;
}

/**
 * Keep everything already in `existing`; take from `fresh` only what is missing.
 * With `rewriteText` (Regenerate, #429) the text fields come from `fresh`, and
 * only the action items are kept and appended to, minus the earlier model
 * suggestions nobody has touched (#436): those are replaced by the new ones.
 */
export function mergeIntoExisting(
  existing: PostmortemWithItems,
  fresh: PostmortemDraft,
  opts: { rewriteText?: boolean } = {},
): PostmortemDraft {
  const keep = (old: string, next: string) => (!opts.rewriteText && old.trim() ? old : next);
  const norm = (s: string) => s.trim().toLowerCase();
  const kept = opts.rewriteText ? existing.action_items.filter((a) => !untouchedAi(a)) : existing.action_items;
  const have = new Set(kept.map((a) => norm(a.description)));
  const added: ActionItemInput[] = [];
  for (const a of fresh.action_items) {
    const text = typeof a === "string" ? a : a.description;
    if (!text.trim() || have.has(norm(text))) continue;
    have.add(norm(text));
    added.push({ description: text, source: "ai" });
  }
  return {
    summary: keep(existing.summary, fresh.summary),
    impact: keep(existing.impact, fresh.impact),
    root_cause: keep(existing.root_cause, fresh.root_cause),
    contributing_factors: keep(existing.contributing_factors, fresh.contributing_factors),
    // Existing items go by id so they keep owner, due date and progress (#291).
    action_items: [...kept.map((a) => ({ id: a.id, description: a.description })), ...added],
  };
}

/** A model suggestion nobody has reworded, owned, dated, ticked or exported (#436). */
function untouchedAi(a: ActionItem): boolean {
  return a.source === "ai" && !a.owner && !a.owner_slack_id && !a.due_at && !a.done && !a.jira_key;
}
