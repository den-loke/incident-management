import { EmptyState } from "@/components/ui/page";
import { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import * as api from "@/lib/api";
import type { AuditEntry } from "@/lib/api";
import { fmt } from "@/lib/format";
import { Link } from "@/lib/router";
import { Select } from "@/components/ui/form";
import { uname } from "@/lib/utils";
import { shortTokenId } from "@/components/McpAgentSettings";
import { SEVERITY_LABEL, type IncidentSeverity } from "@/types";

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
  "alert.refire_linked": "Alert fired again",
  "alert.status_changed": "Partner status changed",
  "drills.keep": "Kept practice incidents",
  "drills.purge": "Cleared practice incidents",
  "drill.page": "Paged the drill on-call",
  "drill_team.member_set": "Added or updated a drill team member",
  "drill_team.member_remove": "Removed a drill team member",
  "feature_request.create": "Added a feature request",
  "feature_request.delete": "Deleted a feature request",
  "feature_request.edit": "Edited a feature request",
  "feature_request.status": "Changed a feature request’s status",
  "incident.message.post": "Posted a message",
  "incident.regions.set": "Changed affected regions",
  "incident.components.set": "Changed affected components",
  "incident.route.set": "Changed route",
  "followup.nudge": "Nudged an overdue follow-up",
  "incident.catch_up": "Joined the channel and was caught up",
  "maintenance.schedule": "Scheduled maintenance",
  "maintenance.cancel": "Cancelled maintenance",
  "oncall.override.set": "Added an on-call override",
  "oncall.override.cancel": "Cancelled an on-call override",
  "oncall.responder.add": "Added an on-call responder",
  "oncall.responder.update": "Edited an on-call responder",
  "oncall.responder.remove": "Removed an on-call responder",
  "oncall.responders.reorder": "Reordered the on-call rotation",
  "oncall.responders.sync": "Synced the on-call roster from Engineering",
  "postmortem.save": "Saved the post-mortem draft",
  "postmortem.action_item.update": "Updated a follow-up",
  "mcp_agent_token.create": "Created an MCP agent token",
  "severity_definition.update": "Edited a severity definition",
  "region.add": "Added a region",
  "region.rename": "Renamed a region",
  "region.archive": "Archived a region",
  "region.restore": "Restored a region",
  "region.reorder": "Reordered the regions",
  "component.add": "Added a component",
  "component.rename": "Renamed a component",
  "component.archive": "Archived a component",
  "component.restore": "Restored a component",
  "component.reorder": "Reordered the components",
  "mcp_agent_token.revoke": "Revoked an MCP agent token",
  "partner.status": "Partner status changed",
  "postmortem.publish": "Published the post-mortem",
  "team.member_add": "Added a team member",
  "team.member_remove": "Removed a team member",
};

/** Never show a raw key: unknown actions become plain words ("foo.bar_baz" → "Foo bar baz"). */
function actionLabel(action: string): string {
  if (ACTION_LABEL[action]) return ACTION_LABEL[action];
  const words = action.replace(/[._]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What the entry was about, in words: an incident links to its page; other items show their title. */
function Target({ e, names }: { e: AuditEntry; names?: Record<string, string> }) {
  if (!e.target_id) return null;
  if (e.target_type === "incident") {
    return (
      <>
        {" · "}
        <Link to={`/incidents/${e.target_id}`} className="underline underline-offset-2 hover:no-underline">
          {e.target_id}
        </Link>
        {e.target_label ? ` ${e.target_label}` : ""}
      </>
    );
  }
  let label = e.target_label;
  if (!label && e.target_type === "team") label = e.target_id.charAt(0).toUpperCase() + e.target_id.slice(1);
  if (!label && e.target_type === "user") label = uname(e.target_id, names).replace(/^@/, "");
  if (!label && e.target_type === "severity" && e.target_id in SEVERITY_LABEL) label = SEVERITY_LABEL[e.target_id as IncidentSeverity];
  if (!label && typeof e.detail?.agent_name === "string") label = e.detail.agent_name;
  if (!label && typeof e.detail?.title === "string") label = e.detail.title;
  // Removed items have no title left; say so instead of showing an id.
  return <span className="text-muted-foreground"> · {label ?? "(removed)"}</span>;
}

/**
 * Render the actor: "web:U123" / "slack:U123" → the person's name;
 * "claude:U123" → "<name> (via Claude)";
 * "system:<component>" → "System (component)"; anything else as-is.
 */
export function actorLabel(actor: string, names?: Record<string, string>): string {
  const m = actor.match(/^(?:web|slack):(.+)$/);
  if (m) return uname(m[1], names).replace(/^@/, "");
  // A person using the MCP connector from Claude (#382).
  const viaClaude = actor.match(/^claude:(.+)$/);
  if (viaClaude) return `${uname(viaClaude[1], names).replace(/^@/, "")} (via Claude)`;
  if (actor === "system") return "System";
  const sys = actor.match(/^system:(.+)$/);
  if (sys) return `System (${sys[1]})`;
  const mcp = actor.match(/^mcp:(.+)$/);
  if (mcp) return `${mcp[1]} (agent)`;
  return uname(actor, names).replace(/^@/, "");
}

export function AuditSection({ names }: { names?: Record<string, string> }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [incident, setIncident] = useState("");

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

  const incidentIds = [...new Set(entries.filter((e) => e.target_type === "incident" && e.target_id).map((e) => e.target_id as string))];
  const shown = incident ? entries.filter((e) => e.target_id === incident) : entries;

  return (
    <div className="space-y-3">
      {incidentIds.length > 0 ? (
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Show</span>
          <Select className="w-auto" value={incident} onChange={(e) => setIncident(e.target.value)} aria-label="Filter by incident">
            <option value="">All activity</option>
            {incidentIds.map((id) => (
              <option key={id} value={id}>{id}</option>
            ))}
          </Select>
        </label>
      ) : null}
    <Card>
      <CardContent className="p-0">
        {shown.length === 0 ? (
          <EmptyState title="Nothing recorded yet">Changes made in Slack or on this site show up here as they happen.</EmptyState>
        ) : (
          shown.map((e, i) => (
            <div key={e.id}>
              {i > 0 && <Separator />}
              <div className="flex items-start justify-between gap-3 px-4 py-2.5 text-sm">
                <div className="min-w-0">
                  <span className="font-medium">{actionLabel(e.action)}</span>
                  <Target e={e} names={names} />
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {actorLabel(e.actor, names)}
                    {typeof e.detail?.agent_token_id === "string" && (
                      <> · token <code title="Agent token id, as listed on the agents page">{shortTokenId(e.detail.agent_token_id)}</code></>
                    )}
                    {" "}· {fmt(e.at)}
                    <Badge variant="outline" className="ml-2">{e.source}</Badge>
                  </div>
                </div>
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
    </div>
  );
}
