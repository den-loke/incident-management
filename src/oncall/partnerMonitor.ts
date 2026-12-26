/// <reference types="@cloudflare/workers-types" />
// Partner status-page monitor. See ROADMAP.md → "Alert routing" (killer use case).
//
// Poll a fixed list of upstream/partner status pages (Statuspage.io-style
// `…/api/v2/status.json`). When a partner is NOT operational, emit an
// external-ROUTED alert — which the alert-routing layer sends to comms + a
// Create-incident button (never pages on-call, since it's not ours to fix).
// When the partner recovers, auto-resolve the alert. Dedup key `partner:<id>`
// makes it fire once per outage and recover cleanly.
//
// Single-tenant / hard-coded: the watched partners are a config VAR
// (PARTNER_STATUS_FEEDS), not a management UI. Injectable fetch for tests.

import type { Env } from "../env";
import { auditSystem } from "../audit/log";
import { escapeMrkdwn } from "../slack/escape";
import { D1Db } from "../status/d1";
import { capAlertTitle, getAlert, ingestAlert, noteRefireInIncident, refreshPage, type AlertRow } from "./alerts";
import { reopenLinkedAlert, updateOpenAlertContent, type AlertContent } from "./alertStore";
import { notifyIncidentOfAlert } from "./notifier";
import { routeNewAlert } from "./routing";

/** Alert source and audit actor for everything the monitor does. */
const SOURCE = "partner-status";

export interface PartnerFeed {
  id: string;
  name: string;
  url: string; // Statuspage summary endpoint (…/api/v2/status.json)
}

// Statuspage status.json shape (the fields we read).
interface StatuspageStatus {
  status?: { indicator?: string; description?: string };
}

/** Test seam: override the fetch used to poll partner feeds. */
type FetchFn = (url: string) => Promise<Response>;
let fetchOverride: FetchFn | undefined;
export function __setPartnerFetch(f: FetchFn | undefined): void {
  fetchOverride = f;
}
function doFetch(url: string): Promise<Response> {
  return (fetchOverride ?? ((u: string) => fetch(u)))(url);
}

/** Parse PARTNER_STATUS_FEEDS; returns [] when unset/invalid (monitor disabled). */
export function parseFeeds(env: Env): PartnerFeed[] {
  const raw = env.PARTNER_STATUS_FEEDS;
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (f): f is PartnerFeed =>
        !!f &&
        typeof (f as PartnerFeed).id === "string" &&
        typeof (f as PartnerFeed).name === "string" &&
        typeof (f as PartnerFeed).url === "string",
    );
  } catch {
    return [];
  }
}

/**
 * Poll one partner feed and reconcile its alert:
 *  - indicator not "none"/absent → firing external alert (create or dedup).
 *  - indicator "none" (operational) → resolve any open alert for this partner.
 * Returns what happened (for tests / logging). Network/parse failure = skip
 * (returns "error") so one bad feed never breaks the others.
 */
export async function pollPartner(
  env: Env,
  feed: PartnerFeed,
): Promise<"firing" | "recovered" | "ok" | "error"> {
  let indicator = "none";
  let description = "";
  try {
    const res = await doFetch(feed.url);
    if (!res.ok) return "error";
    const data = (await res.json()) as StatuspageStatus;
    indicator = (data.status?.indicator ?? "none").toLowerCase();
    description = data.status?.description ?? "";
  } catch {
    return "error";
  }
  return reconcilePartner(env, feed, indicator, description);
}

type KnownAlert = AlertRow & { incident_open: number; incident_channel: string | null };

/**
 * Handle a check for a partner whose outage we already know about (#676). The
 * monitor asks every few minutes, so most checks say nothing new:
 *  - same status and description → nothing at all;
 *  - something changed → the alert and its Slack notice show it, and the open
 *    incident (if any) gets one line. The incident's severity stays with its lead;
 *  - down again after recovering, with the incident still open → the same alert
 *    reopens and the incident hears once, so later checks compare against it.
 * Returns false when this is a new outage for ingestAlert: nothing known, or
 * the alert's incident is already resolved (#535).
 */
async function reconcileKnownOutage(
  env: Env,
  key: string,
  content: AlertContent,
  indicator: string,
): Promise<boolean> {
  const known = await env.DB.prepare(
    `SELECT a.*, c.channel AS incident_channel,
            CASE WHEN i.status IS NOT NULL AND i.status != 'resolved' THEN 1 ELSE 0 END AS incident_open
       FROM oncall_alerts a
       LEFT JOIN incidents i ON i.id = a.incident_id
       LEFT JOIN incident_channels c ON c.incident_id = i.id
      WHERE a.dedup_key = ? AND (a.status IN ('firing','ack') OR i.status != 'resolved')
      ORDER BY a.status IN ('firing','ack') DESC, a.received_at DESC LIMIT 1`,
  )
    .bind(key)
    .first<KnownAlert>();
  if (!known) return false;
  if (known.incident_id && !known.incident_open) return false;

  if (known.status === "resolved") {
    // Lost the race to another check: that one has said it.
    if (!(await reopenLinkedAlert(env, known.id, content, new Date().toISOString()))) return true;
    await showCurrent(env, known.id);
    await noteRefireInIncident(
      env,
      new D1Db(env.DB),
      known.incident_id!,
      { title: content.title, source: SOURCE },
      key,
      !!known.attached_by,
    );
    return true;
  }

  if (!(await updateOpenAlertContent(env, known.id, content))) return true;
  await auditSystem(env, SOURCE, "alert.status_changed", { type: "alert", id: known.id }, {
    dedup_key: key,
    indicator,
    from_severity: known.severity,
    severity: content.severity,
  });
  await showCurrent(env, known.id);
  if (known.incident_channel) {
    await notifyIncidentOfAlert(
      env,
      known.incident_channel,
      `:arrows_counterclockwise: The partner's status changed to "${escapeMrkdwn(indicator)}": *${escapeMrkdwn(content.title)}* (was *${escapeMrkdwn(known.title)}*). This incident's severity has not been changed.`,
    );
  }
  return true;
}

/** Rewrite the alert's Slack notice from what is stored now. */
async function showCurrent(env: Env, alertId: string): Promise<void> {
  const alert = await getAlert(env, alertId);
  if (alert) await refreshPage(env, new D1Db(env.DB), alert);
}

/**
 * Reconcile one partner's alert from an already-read Statuspage indicator.
 * Split from pollPartner so the practice API can drive the same path on the
 * test env without a reachable status page.
 */
export async function reconcilePartner(
  env: Env,
  feed: Pick<PartnerFeed, "id" | "name">,
  indicator: string,
  description = "",
): Promise<"firing" | "recovered" | "ok"> {
  const key = `partner:${feed.id}`;
  if (indicator !== "none") {
    // Partner has an issue → external-routed alert (comms, not paging).
    const severity =
      indicator === "critical" ? "sev1" : indicator === "major" ? "sev2" : "sev3";
    const content: AlertContent = {
      title: capAlertTitle(`${feed.name}: ${description || indicator}`),
      body: `Upstream partner *${feed.name}* reports status "${indicator}".`,
      severity,
    };
    // Already known: a repeated check is not a new firing (#676).
    if (await reconcileKnownOutage(env, key, content, indicator)) return "firing";
    const out = await ingestAlert(env, {
      ...content,
      dedup_key: key,
      source: SOURCE,
      route: "external",
      status: "firing",
    });
    // A genuinely new firing → route it (external → comms notice, no page).
    if (out.result === "created") {
      await routeNewAlert(env, out.alert);
    }
    return "firing";
  }

  // Operational → close any open alert for this partner (auto-resolve).
  const out = await ingestAlert(env, {
    title: `${feed.name}: operational`,
    dedup_key: key,
    source: SOURCE,
    status: "resolved",
  });
  return out.result === "resolved" ? "recovered" : "ok";
}

/** Poll every configured partner feed. No-op when the monitor is unconfigured. */
export async function pollPartnerStatus(env: Env): Promise<{ polled: number }> {
  const feeds = parseFeeds(env);
  for (const feed of feeds) {
    await pollPartner(env, feed);
  }
  return { polled: feeds.length };
}
