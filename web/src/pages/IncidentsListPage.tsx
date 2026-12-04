import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { IncidentBadge, SeverityBadge } from "@/components/StatusBadge";
import { fmt, fmtDuration, sortBySeverity } from "@/components/incidentUi";
import { ListRow } from "@/components/ui/list-row";
import { regionsLabel } from "@/components/Regions";
import { EmptyState, PageHeader } from "@/components/ui/page";
import type { Incident, StatusResponse } from "@/types";
import { ROUTING_PATH_LABEL } from "@/types";

function Row({ inc }: { inc: Incident }) {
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
        </>
      }
      aside={
        <>
          <SeverityBadge severity={inc.severity} />
          <Badge variant="outline">{ROUTING_PATH_LABEL[inc.routing_path]}</Badge>
          <IncidentBadge status={inc.status} />
        </>
      }
    />
  );
}

function Group({ title, items }: { title: string; items: Incident[] }) {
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
              <Row inc={inc} />
            </div>
          ))}
        </CardContent>
      </Card>
    </section>
  );
}

export function IncidentsListPage({ data }: { data: StatusResponse }) {
  const real = data.incidents.filter((i) => !i.is_drill);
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
          <Group title="Active" items={active} />
          <Group title="Resolved" items={resolved} />
          <Group title="Drills (E2E and practice)" items={drills} />
        </>
      )}
    </div>
  );
}
