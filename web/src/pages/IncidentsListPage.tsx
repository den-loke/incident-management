import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { IncidentBadge, SeverityBadge } from "@/components/StatusBadge";
import { fmt, fmtDuration, sortBySeverity } from "@/components/incidentUi";
import { ListRow } from "@/components/ui/list-row";
import { regionsLabel } from "@/components/Regions";
import { EmptyState, PageHeader } from "@/components/ui/page";
import { useState } from "react";
import { Select } from "@/components/ui/form";
import type { Incident, StatusResponse } from "@/types";
import { responseLabel, SEVERITY_TIERS } from "@/types";
import { uname } from "@/lib/utils";
import { agoLabel } from "@/lib/live";

function leadOf(inc: Incident): string | undefined {
  const by = new Map(inc.roles.map((r) => [r.role, r.slack_user_id]));
  return by.get("customer_support_lead") ?? by.get("engineering_lead");
}

function Row({ inc, names }: { inc: Incident; names?: Record<string, string> }) {
  const lead = leadOf(inc);
  const quietSecs = inc.last_updated_at ? Math.max(0, Math.round((Date.now() - new Date(inc.last_updated_at).getTime()) / 1000)) : null;
  return (
    <ListRow
      to={`/incidents/${inc.id}`}
      title={inc.name}
      meta={
        <>
          {regionsLabel(inc.regions)} ·{" "}
          {inc.resolved_at
            ? `Opened ${fmt(inc.created_at)} · Resolved ${fmt(inc.resolved_at)}`
            : `open ${fmtDuration(inc.created_at, new Date().toISOString())}`}
          {!inc.resolved_at ? (
            <>
              {" · "}
              {quietSecs == null ? "no update yet" : `updated ${agoLabel(quietSecs)}`}
              {" · "}
              {lead ? `Lead ${uname(lead, names)}` : <span className="font-medium text-foreground">no lead</span>}
            </>
          ) : null}
        </>
      }
      aside={
        <>
          <SeverityBadge severity={inc.severity} />
          <Badge variant="outline">{responseLabel(inc.routing_path, inc.severity)}</Badge>
          <IncidentBadge status={inc.status} forceClosed={!!inc.force_closed_at} />
        </>
      }
    />
  );
}

function Group({ title, items, names }: { title: string; items: Incident[]; names?: Record<string, string> }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h2 className="mb-3 text-base font-semibold tracking-tight">
        {title} <span className="ml-1 font-normal text-muted-foreground">{items.length}</span>
      </h2>
      <Card>
        <CardContent className="p-0">
          {items.map((inc, i) => (
            <div key={inc.id}>
              {i > 0 && <Separator />}
              <Row inc={inc} names={names} />
            </div>
          ))}
        </CardContent>
      </Card>
    </section>
  );
}

export function IncidentsListPage({ data }: { data: StatusResponse }) {
  // Severity and route filters live here now (they used to be an Incident history section on Follow-ups).
  const [severity, setSeverity] = useState("");
  const [route, setRoute] = useState("");
  const [mine, setMine] = useState(false);
  const me = data.viewer.user_id;
  const isMine = (i: Incident) => i.declared_by?.replace(/^(web|slack|claude):/, "") === me || i.roles.some((r) => r.slack_user_id === me);
  const filtering = Boolean(severity || route || mine);
  const real = data.incidents.filter(
    (i) => !i.is_drill && (!severity || i.severity === severity) && (!route || i.routing_path === route) && (!mine || isMine(i)),
  );
  const drills = data.incidents.filter((i) => i.is_drill);
  // Worst first, then longest open; the resolved list keeps the API's newest-first order.
  const active = sortBySeverity(real.filter((i) => i.status !== "resolved"));
  const resolved = real.filter((i) => i.status === "resolved");
  return (
    <div className="space-y-10">
      <PageHeader
        title="Incidents"
        live
        description="Everything declared so far. Open one to post updates, change severity, resolve it or write the post-mortem."
        actions={
          <>
            <label className="flex h-8 items-center gap-1.5 text-sm">
              <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
              Mine
            </label>
            <Select className="h-8 w-auto" value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Filter by severity">
              <option value="">All severities</option>
              {SEVERITY_TIERS.map((t) => (
                <option key={t.value} value={t.value}>{t.code}</option>
              ))}
            </Select>
            <Select className="h-8 w-auto" value={route} onChange={(e) => setRoute(e.target.value)} aria-label="Filter by route">
              <option value="">All responses</option>
              <option value="internal">Full response</option>
              <option value="external">Partner outage</option>
              <option value="support">Minor</option>
            </Select>
          </>
        }
      />
      {data.incidents.length === 0 ? (
        <Card>
          <EmptyState title="No incidents yet">
            Declare one with the button at the top right, or in Slack with <code className="rounded bg-muted px-1">/incident declare</code>.
            Alerts on the On-call page can also be turned into incidents.
          </EmptyState>
        </Card>
      ) : (
        <>
          {filtering && active.length + resolved.length === 0 ? (
            <Card>
              <EmptyState title="No incidents match">Try “All severities” and “All routes”, or untick “Mine”.</EmptyState>
            </Card>
          ) : null}
          <Group title="Active" items={active} names={data.user_names} />
          <Group title="Resolved" items={resolved} names={data.user_names} />
          {!filtering ? <Group title="Drills (E2E and practice)" items={drills} names={data.user_names} /> : null}
        </>
      )}
    </div>
  );
}
