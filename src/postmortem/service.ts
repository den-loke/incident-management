/// <reference types="@cloudflare/workers-types" />
// Post-mortem generation service. Loads an incident's timeline from D1, asks the
// summarizer for a structured draft, and persists it via PostmortemStore.
// Shared by the resolve auto-draft hook and the "regenerate" API route.

import type { Env } from "../env";
import { D1Db } from "../status/d1";
import type { Incident, IncidentUpdate } from "../status/types";
import { PostmortemStore } from "./store";
import type { PostmortemWithItems } from "./types";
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
  if (env.AUTH_MODE === "bypass") return new FakeSummarizer();
  return new OpenAiSummarizer(env.OPENAI_API_KEY, smartModel(env));
}

/**
 * (Re)generate the post-mortem draft for an incident from its timeline.
 * Returns null if the incident does not exist. No-op overwrite if the
 * post-mortem is already published (PostmortemStore enforces this).
 */
export async function generatePostmortemDraft(
  env: Env,
  incidentId: string,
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
  return store.saveDraft(incidentId, {
    summary: fields.summary,
    impact: fields.impact,
    root_cause: fields.root_cause,
    contributing_factors: fields.contributing_factors,
    action_items: fields.action_items,
  });
}
