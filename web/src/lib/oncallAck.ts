// Pure helpers for the web On-call page's Ack button (#469). Kept free of React
// and path aliases so the root test suite can import them.

interface AckableAlert {
  status: "firing" | "ack" | "resolved";
  trail: { level: number; acked_at: string | null }[];
}

/**
 * Whether Ack would do anything: the server only acks the alert's current
 * escalation level, so an alert with no ladder (external notices, #469) or
 * whose current level is already acked has nothing to acknowledge.
 */
export function canAckAlert(alert: AckableAlert): boolean {
  if (alert.status !== "firing" || alert.trail.length === 0) return false;
  const top = Math.max(...alert.trail.map((t) => t.level));
  return alert.trail.some((t) => t.level === top && !t.acked_at);
}

/** Plain words for an ack the server refused (#469). */
export function ackRefusalText(reason: "no_open_escalation" | "already_acked" | "alert_recovered"): string {
  if (reason === "already_acked") return "Already acknowledged by someone else.";
  if (reason === "alert_recovered") return "This alert already recovered, so there is nothing to acknowledge.";
  return "Nothing to acknowledge: nobody was paged for this alert.";
}
