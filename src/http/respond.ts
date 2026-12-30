/// <reference types="@cloudflare/workers-types" />
// Helpers shared by the HTTP routes in src/http/routes (they lived at the top of
// src/index.ts before the route table, #421).
import type { Env } from "../env";
import { parseComponentIds } from "../incidents/incidentComponents";
import { INCIDENT_STATUSES, type IncidentStatus } from "../status/types";
import { D1Db } from "../status/d1";
import { cleanPhone, isPhone } from "../oncall/phone";
import { type Body, refuse } from "./validate";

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

/** Web text limits, the same as the MCP and practice routes (#312). */
export const WEB_NAME_MAX = 200;
export const WEB_TEXT_MAX = 10000;
/** Longest responder phone accepted (E.164 is at most 16 characters). */
export const PHONE_MAX = 32;

/**
 * A body's `phone`, cleaned to E.164 (#747). Absent: undefined (keep what is
 * stored). null or blank: null (clear it). Anything that isn't an
 * international number is refused with `code` and a message saying so.
 */
export function phoneOf(b: Body, code: string, opts: { max?: number } = {}): string | null | undefined {
  const raw = b.nullableString("phone", code, opts);
  if (raw === undefined || raw === null) return raw;
  const phone = cleanPhone(raw);
  if (!phone) return null;
  if (!isPhone(phone)) refuse(code, { message: "Use the international format, for example +61412345678." });
  return phone;
}

export function isIncidentStatus(v: unknown): v is IncidentStatus {
  return (
    typeof v === "string" &&
    (INCIDENT_STATUSES as readonly string[]).includes(v)
  );
}

export const isClaimableRole = (v: unknown): v is "engineering_lead" | "customer_support_lead" =>
  v === "engineering_lead" || v === "customer_support_lead";

/** Affected components from a body: known component ids only (`invalid_components` names the bad one). */
export async function componentsOf(env: Env, b: Body): Promise<string[]> {
  try {
    return await parseComponentIds(env, b.raw.components, true);
  } catch (e) {
    return refuse("invalid_components", { message: (e as Error).message });
  }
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
