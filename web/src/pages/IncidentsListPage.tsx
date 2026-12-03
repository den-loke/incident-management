import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { IncidentBadge } from "@/components/StatusBadge";
import { fmt } from "@/components/incidentUi";
import { Link } from "@/lib/router";
import { regionsLabel } from "@/components/Regions";
import { EmptyState, PageHeader } from "@/components/ui/page";
import type { Incident, StatusResponse } from "@/types";
import { SEVERITY_LABEL, ROUTING_PATH_LABEL } from "@/types";

function Row({ inc }: { inc: Incident }) {
  return (
    <Link to={`/incidents/${inc.id}`} className="flex items-start justify-between gap-3 px-5 py-3.5 transition-colors hover:bg-muted/50">
      <div className="min-w-0">
        <div className="truncate text-sm font-medium">{inc.name}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {regionsLabel(inc.regions)} · Opened {fmt(inc.created_at)}
          {inc.resolved_at ? ` · Resolved ${fmt(inc.resolved_at)}` : ""}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Badge variant="outline">{SEVERITY_LABEL[inc.severity]}</Badge>
        <Badge variant="outline">{ROUTING_PATH_LABEL[inc.routing_path]}</Badge>
        <IncidentBadge status={inc.status} />
      </div>
    </Link>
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
  const active = real.filter((i) => i.status !== "resolved");
  const resolved = real.filter((i) => i.status === "resolved");
  return (
    <div className="space-y-10">
      <PageHeader
        title="Incidents"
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
