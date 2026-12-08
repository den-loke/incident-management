/// <reference types="@cloudflare/workers-types" />
// Shared response and request-body helpers for the HTTP routes.

import type { Env } from "../env";
import { INCIDENT_STATUSES, type IncidentStatus } from "../status/types";
import { D1Db } from "../status/d1";

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Scan any JSON-serializable value for Slack user ids (U…/W…) so we can resolve
 * them to display names in one batch. Matches Slack's id shape on string values. */
export function collectUserIds(payload: unknown): string[] {
  const ids = new Set<string>();
  const re = /^[UW][A-Z0-9]{6,}$/;
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      // `web:U…` is the same person acting from the dashboard.
      const id = v.replace(/^web:/, "");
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
export async function readJson(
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
export const WEB_NAME_MAX = 200;
export const WEB_TEXT_MAX = 10000;
/** A field counts as sent unless it is missing, null or an empty string (the web form sends those for "not chosen"). */
export function given(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "";
}
export function tooLong(field: string, max: number): Response {
  return json({ error: "too_long", field, max, message: `${field} must be ${max} characters or fewer` }, 400);
}

export function isIncidentStatus(v: unknown): v is IncidentStatus {
  return (
    typeof v === "string" &&
    (INCIDENT_STATUSES as readonly string[]).includes(v)
  );
}

/** Coerce an unknown JSON field to a trimmed string (empty when absent). */
export function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** A post-mortem action item from a request body: a string, or {id?, description}. */
export function pmItem(v: unknown): { id?: string; description: string } | null {
  if (typeof v === "string") return { description: v };
  if (v && typeof v === "object" && typeof (v as { description?: unknown }).description === "string") {
    const o = v as { id?: unknown; description: string };
    return { id: typeof o.id === "string" ? o.id : undefined, description: o.description };
  }
  return null;
}

/** Look up the Slack channel that owns an incident (for posting panels). */
export async function incidentChannel(env: Env, incidentId: string): Promise<string | null> {
  const row = await new D1Db(env.DB).get<{ channel: string }>(
    "SELECT channel FROM incident_channels WHERE incident_id = ?",
    [incidentId],
  );
  return row?.channel ?? null;
}

/** True when the incident id exists in D1. Guards routes that would otherwise
 * spin up an empty Durable Object (or hit a foreign key) for a bogus id (#153). */
export async function incidentExists(env: Env, incidentId: string): Promise<boolean> {
  const row = await new D1Db(env.DB).get<{ id: string }>("SELECT id FROM incidents WHERE id = ?", [incidentId]);
  return row !== null && row !== undefined;
}
// Post-mortem edit limits (keeps one request from storing megabytes).
export const MAINT_MAX_MS = 90 * 24 * 60 * 60 * 1000; // longest maintenance window
export const MAINT_BODY_MAX = 5_000;
export const PM_FIELD_MAX = 20_000;
export const PM_ITEMS_MAX = 50;
export const PM_ITEM_MAX = 2_000;
