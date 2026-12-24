import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { fmt } from "@/components/incidentUi";
import { uname } from "@/lib/utils";

// Paging on the incident page (#637): every on-call page for this incident
// (who was paged at each step, how, whether it got through, who acknowledged)
// and every escalation to a named person. Same data as the Slack card and Claude.

type Channel = "slack" | "sms" | "voice";
interface PageStep {
  level: number;
  target: string | null;
  broadcast: boolean;
  at: string;
  deliveries: { channel: Channel; ok: boolean }[];
}
interface PageState {
  alert_id: string;
  kind: "drill" | "lead" | "alert";
  title: string;
  steps: PageStep[];
  acknowledged: { by: string; at: string } | null;
  open: boolean;
  ended: boolean;
}
interface EscalationState {
  target: string;
  from: string;
  at: string;
  status: "waiting" | "answered" | "here" | "failed";
  answered_at: string | null;
  /** When texts and calls were asked for (#641). */
  deliveries?: { channel: Channel; ok: boolean }[];
  phone_skipped?: "no_phone" | "not_set_up";
}
export interface IncidentPaging {
  pages: PageState[];
  escalations: EscalationState[];
}

const KIND: Record<PageState["kind"], string> = { drill: "Drill on-call page", lead: "Engineering Lead page", alert: "On-call page" };
const WORD: Record<Channel, string> = { slack: "Slack", sms: "text", voice: "call" };

function who(id: string, names?: Record<string, string>): string {
  if (id.startsWith("twilio:")) return "phone";
  return uname(id.replace(/^(web|slack|claude):/, ""), names);
}

export function PagingSection({ incidentId, refreshKey }: { incidentId: string; refreshKey?: unknown }) {
  const [paging, setPaging] = useState<IncidentPaging | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch(`/api/incidents/${encodeURIComponent(incidentId)}/paging`, { credentials: "same-origin" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { paging: IncidentPaging; user_names?: Record<string, string> } | null) => {
          if (live && d) {
            setPaging(d.paging);
            setNames(d.user_names ?? {});
          }
        })
        .catch(() => {});
    void load();
    // Pages move on by themselves (every few minutes), so look again now and then.
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [incidentId, refreshKey]);
  if (!paging || (paging.pages.length === 0 && paging.escalations.length === 0)) return null;
  return (
    <Card data-testid="paging-section">
      <CardHeader>
        <CardTitle className="text-base">Paging</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {paging.pages.map((p) => (
          <div key={p.alert_id} className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{KIND[p.kind]}</span>
              {p.acknowledged ? (
                <Badge variant="outline">Acknowledged by {who(p.acknowledged.by, names)} · {fmt(p.acknowledged.at)}</Badge>
              ) : p.open ? (
                <Badge variant="outline" className="border-destructive text-destructive">Nobody has acknowledged yet</Badge>
              ) : p.ended ? (
                <Badge variant="outline">Ended without an acknowledgement</Badge>
              ) : null}
            </div>
            <ol className="space-y-0.5 text-muted-foreground">
              {p.steps.map((s) => (
                <li key={s.level}>
                  {fmt(s.at)} · {s.broadcast ? "Everyone in the channel" : s.target ? who(s.target, names) : <span className="font-medium text-foreground">nobody on call</span>}
                  {" · "}
                  {s.deliveries.map((d, i) => (
                    <span key={i}>
                      {i > 0 ? ", " : ""}
                      {d.ok ? WORD[d.channel] : <span className="font-medium text-destructive">{WORD[d.channel]} failed</span>}
                    </span>
                  ))}
                </li>
              ))}
            </ol>
          </div>
        ))}
        {paging.escalations.map((e, i) => (
          <div key={`esc-${i}`} className="flex flex-wrap items-center gap-2">
            <span>
              <span className="font-medium">Escalated</span> to {who(e.target, names)} by {who(e.from, names)} · {fmt(e.at)}
              {e.deliveries ? (
                <>
                  {" · "}
                  {e.deliveries.map((d, j) => (
                    <span key={j}>
                      {j > 0 ? ", " : ""}
                      {d.ok ? WORD[d.channel] : <span className="font-medium text-destructive">{WORD[d.channel]} failed</span>}
                    </span>
                  ))}
                </>
              ) : e.phone_skipped === "no_phone" ? (
                " · Slack only: no phone number on file"
              ) : e.phone_skipped === "not_set_up" ? (
                " · Slack only: texts and calls aren't set up"
              ) : null}
            </span>
            {e.status === "failed" ? (
              <Badge variant="outline" className="border-destructive text-destructive">Direct message not delivered</Badge>
            ) : e.status === "here" ? (
              <Badge variant="outline">Already in the channel</Badge>
            ) : e.status === "answered" ? (
              <Badge variant="outline">Answered · {fmt(e.answered_at!)}</Badge>
            ) : (
              <Badge variant="outline" className="border-destructive text-destructive">No answer yet</Badge>
            )}
          </div>
        ))}
        <p className="text-xs text-muted-foreground">Acknowledging a page doesn't make anyone the lead.</p>
      </CardContent>
    </Card>
  );
}
