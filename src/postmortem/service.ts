/// <reference types="@cloudflare/workers-types" />
// Post-mortem generation service. Loads an incident's timeline from D1, asks the
// summarizer for a structured draft, and persists it via PostmortemStore.
// Shared by the resolve auto-draft hook and the "regenerate" API route.

import { integrationsFaked } from "../clients/deps";
import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { Incident, IncidentUpdate } from "../status/types";
import { PostmortemStore } from "./store";
import type { PostmortemDraft, PostmortemWithItems } from "./types";
import type { Summarizer, TimelineEntry } from "../clients/openai";
import { OpenAiSummarizer } from "../clients/openai";
import { smartModel } from "../ai/models";
import { FakeSummarizer } from "../clients/fakeOpenai";
import { listIncidentMessages } from "../incidents/messages";
import { loadIncidentMaintenance } from "../maintenance/overlap";

// Test seam mirroring the DO's: tests register a fake summarizer here so the
// service never calls OpenAI. Bypass mode also uses a fake.
let summarizerOverride: ((env: Env) => Summarizer) | undefined;
export function __setPostmortemSummarizer(f: ((env: Env) => Summarizer) | undefined): void {
  summarizerOverride = f;
}

export function buildPostmortemSummarizer(env: Env): Summarizer {
  if (summarizerOverride) return summarizerOverride(env);
  if (integrationsFaked(env)) return new FakeSummarizer();
  return new OpenAiSummarizer(env.OPENAI_API_KEY, smartModel(env));
}

/**
 * (Re)generate the post-mortem draft for an incident from its timeline.
 * Returns null if the incident does not exist. No-op overwrite if the
 * post-mortem is already published (PostmortemStore enforces this).
 *
 * `keepExisting` is for the automatic draft on resolve (#292): a draft someone
 * already started is kept. Only fields still empty are filled, and generated
 * action items are added after the existing ones unless the same text is
 * already there. The explicit "Regenerate" route overwrites, as before.
 */
export async function generatePostmortemDraft(
  env: Env,
  incidentId: string,
  opts: { keepExisting?: boolean } = {},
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
  const timeline: TimelineEntry[] = [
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
    action_items: fields.action_items,
  };
  // Read the existing draft only now, after the slow model call, so an edit
  // saved while the model was thinking is kept too.
  const existing = opts.keepExisting ? await store.get(incidentId) : null;
  return store.saveDraft(incidentId, existing ? mergeIntoExisting(existing, fresh) : fresh);
}

/** Keep everything already in `existing`; take from `fresh` only what is missing. */
export function mergeIntoExisting(existing: PostmortemWithItems, fresh: PostmortemDraft): PostmortemDraft {
  const keep = (old: string, next: string) => (old.trim() ? old : next);
  const norm = (s: string) => s.trim().toLowerCase();
  const have = new Set(existing.action_items.map((a) => norm(a.description)));
  const added: string[] = [];
  for (const a of fresh.action_items) {
    const text = typeof a === "string" ? a : a.description;
    if (!text.trim() || have.has(norm(text))) continue;
    have.add(norm(text));
    added.push(text);
  }
  return {
    summary: keep(existing.summary, fresh.summary),
    impact: keep(existing.impact, fresh.impact),
    root_cause: keep(existing.root_cause, fresh.root_cause),
    contributing_factors: keep(existing.contributing_factors, fresh.contributing_factors),
    // Existing items go by id so they keep owner, due date and progress (#291).
    action_items: [...existing.action_items.map((a) => ({ id: a.id, description: a.description })), ...added],
  };
}
