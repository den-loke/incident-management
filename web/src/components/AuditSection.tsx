import { EmptyState } from "@/components/ui/page";
import { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import * as api from "@/lib/api";
import type { AuditEntry } from "@/lib/api";
import { fmt } from "@/components/incidentUi";
import { uname } from "@/lib/utils";

// Human labels for the audit action verbs (hard-coded — the action set is fixed).
const ACTION_LABEL: Record<string, string> = {
  "incident.declare": "Declared incident",
  "incident.update.post": "Posted update",
  "incident.severity.set": "Changed severity",
  "incident.resolve.request": "Requested resolve",
  "incident.resolve.confirm": "Confirmed resolve",
  "incident.resolve.cancel": "Cancelled resolve request",
  "incident.role.claim": "Claimed a role",
  "incident.escalate": "Escalated to someone",
  "incident.summarize": "Asked for a summary",
  "incident.summary.auto": "Posted automatic summary",
  "incident.stakeholder_reminder": "Reminded stakeholders",
  "incident.resolve_pending_reminder": "Reminded about pending resolve",
  "incident.jira.create": "Created Jira issue",
  "incident.jira.link": "Linked Jira issue",
  "suggestion.accept": "Accepted a suggestion",
  "statuspage.publish": "Published to Statuspage",
  "ask.query": "Asked a question",
  "suggestion.reject": "Rejected a suggestion",
  "stakeholder.opt_in": "Opted in as stakeholder",
  "stakeholder.opt_out": "Opted out as stakeholder",
  "alert.create": "Alert fired",
  "alert.auto_resolve": "Alert recovered",
  "alert.ack": "Acknowledged alert",
  "alert.page": "Paged on-call",
  "alert.promote": "Created incident from alert",
  "maintenance.activate": "Maintenance started",
  "maintenance.complete": "Maintenance finished",
  "oncall.shifts.generate": "Generated on-call shifts",
};

/**
 * Render the actor: "web:U123" / "slack:U123" → the person's name;
 * "system:<component>" → "System (component)"; anything else as-is.
 */
function actorLabel(actor: string, names?: Record<string, string>): string {
  const m = actor.match(/^(?:web|slack):(.+)$/);
  if (m) return uname(m[1], names).replace(/^@/, "");
  if (actor === "system") return "System";
  const sys = actor.match(/^system:(.+)$/);
  if (sys) return `System (${sys[1]})`;
  return uname(actor, names).replace(/^@/, "");
}

export function AuditSection({ names }: { names?: Record<string, string> }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api
      .fetchAudit(200)
      .then(setEntries)
      .catch((e) => setErr(String((e as Error).message)));
  }, []);

  if (err) {
    return (
      <Card>
        <CardContent className="py-4 text-sm text-muted-foreground">
          Couldn’t load the audit log: {err}
        </CardContent>
      </Card>
    );
  }
  if (!entries) return <p className="text-sm text-muted-foreground">Loading audit log…</p>;

  return (
    <Card>
      <CardContent className="p-0">
        {entries.length === 0 ? (
          <EmptyState title="Nothing recorded yet">Changes made in Slack or on this site show up here as they happen.</EmptyState>
        ) : (
          entries.map((e, i) => (
            <div key={e.id}>
              {i > 0 && <Separator />}
              <div className="flex items-start justify-between gap-3 px-4 py-2.5 text-sm">
                <div className="min-w-0">
                  <span className="font-medium">{ACTION_LABEL[e.action] ?? e.action}</span>
                  {e.target_id ? (
                    <span className="text-muted-foreground"> · {e.target_id}</span>
                  ) : null}
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {actorLabel(e.actor, names)} · {fmt(e.at)}
                    <Badge variant="outline" className="ml-2">{e.source}</Badge>
                  </div>
                </div>
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
