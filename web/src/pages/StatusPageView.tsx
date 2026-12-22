import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { ComponentBadge, IncidentBadge, SeverityBadge } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { overallLine, fmt, fmtDuration, sortBySeverity, worstIncident } from "@/components/incidentUi";
import { Link } from "@/lib/router";
import { regionsLabel } from "@/components/Regions";
import { EmptyState, PageHeader } from "@/components/ui/page";
import { ListRow } from "@/components/ui/list-row";
import { cn } from "@/lib/utils";
import type { StatusResponse } from "@/types";
import { SEVERITY_LABEL } from "@/types";

function Dot({ healthy, active }: { healthy: boolean; active: boolean }) {
  return (
    <span className="relative flex h-3 w-3 shrink-0">
      {!healthy && (
        <span className={cn("absolute inline-flex h-full w-full animate-ping rounded-full opacity-60", active ? "bg-bad" : "bg-warn")} />
      )}
      <span className={cn("relative inline-flex h-3 w-3 rounded-full", healthy ? "bg-ok" : active ? "bg-bad" : "bg-warn")} />
    </span>
  );
}

export function StatusPageView({ data }: { data: StatusResponse }) {
  const active = sortBySeverity(data.incidents.filter((i) => i.status !== "resolved" && !i.is_drill));
  // An archived component (#465) still shows while it isn't operational, so
  // archiving never hides a status the page was already showing.
  const shown = data.components.filter((c) => !c.archived_at || c.status !== "operational");
  const line = overallLine(shown, active.length > 0);
  const worst = worstIncident(active);
  const healthy = active.length === 0 && shown.every((c) => c.status === "operational");

  return (
    <div className="space-y-10">
      <PageHeader
        title="Status"
        live
        description="How our product is doing right now. Only people in our Slack workspace can see this page."
      />

      <Card>
        {worst ? (
          <Link
            to={`/incidents/${worst.id}`}
            className="flex items-center gap-3 p-6 transition-colors hover:bg-accent/40"
          >
            <Dot healthy={false} active />
            <span className="min-w-0">
              <span className="block text-lg font-semibold tracking-tight">
                {active.length === 1
                  ? worst.name
                  : `${active.length} active incidents, worst is ${SEVERITY_LABEL[worst.severity]}: ${worst.name}`}
              </span>
              <span className="mt-0.5 block text-sm text-muted-foreground">
                {SEVERITY_LABEL[worst.severity]} · open for {fmtDuration(worst.created_at, new Date().toISOString())}
                {active.length > 1 ? " · see all below" : ""}
              </span>
            </span>
          </Link>
        ) : (
          <CardContent className="flex items-center gap-3 p-6">
            <Dot healthy={healthy} active={false} />
            <span className="text-lg font-semibold tracking-tight">{line}</span>
          </CardContent>
        )}
      </Card>

      <section>
        <h2 className="text-base font-semibold tracking-tight">Components</h2>
        <p className="mb-3 mt-0.5 text-sm text-muted-foreground">
          Each part of the product and its health. Scheduled maintenance changes these automatically, and an open incident marks the components it affects as degraded until it is resolved.
        </p>
        <Card>
          <CardContent className="p-0">
            {shown.length === 0 ? (
              <EmptyState title="No components set up">
                Add the parts of the product you want to track on the{" "}
                <Link to="/regions-components" className="underline underline-offset-2">
                  Regions and components
                </Link>{" "}
                settings page.
              </EmptyState>
            ) : (
              shown.map((c, i) => (
                <div key={c.id}>
                  {i > 0 && <Separator />}
                  <div className="flex items-center justify-between px-5 py-3.5">
                    <span className="min-w-0 text-sm font-medium">
                      {c.name}
                      {c.incident ? (
                        <Link
                          to={`/incidents/${c.incident.id}`}
                          className="ml-2 text-xs font-normal text-muted-foreground underline underline-offset-2 hover:text-foreground hover:no-underline"
                        >
                          {c.incident.id}
                        </Link>
                      ) : null}
                    </span>
                    <ComponentBadge status={c.status} />
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </section>

      <section>
        <h2 className="mb-3 text-base font-semibold tracking-tight">
          Active incidents
        </h2>
        {active.length === 0 ? (
          <Card>
            <EmptyState title="No active incidents">
              If something’s wrong, use “Declare incident” at the top right or{" "}
              <code className="rounded bg-muted px-1">/incident declare</code> in Slack. Not sure it counts? See the{" "}
              <Link to="/decision-guide" className="font-medium text-foreground underline underline-offset-4">
                decision guide
              </Link>
              .
            </EmptyState>
          </Card>
        ) : (
          <Card>
            <CardContent className="p-0">
              {active.map((inc, i) => (
                <div key={inc.id}>
                  {i > 0 && <Separator />}
                  <ListRow
                    to={`/incidents/${inc.id}`}
                    title={inc.name}
                    meta={<>{regionsLabel(inc.regions)} · open {fmtDuration(inc.created_at, new Date().toISOString())}</>}
                    aside={<><SeverityBadge severity={inc.severity} /><IncidentBadge status={inc.status} forceClosed={!!inc.force_closed_at} /></>}
                  />
                </div>
              ))}
            </CardContent>
          </Card>
        )}
      </section>

      <MaintenanceSummary windows={data.maintenance} />
    </div>
  );
}

function MaintenanceSummary({ windows }: { windows: StatusResponse["maintenance"] }) {
  // Surface planned + ongoing maintenance on the status page (read-only; manage
  // on the Maintenance page). Completed/cancelled windows are hidden here.
  const upcoming = windows.filter((w) => w.status === "scheduled" || w.status === "active");
  if (upcoming.length === 0) return null;
  return (
    <section>
      <h2 className="mb-3 text-base font-semibold tracking-tight">
        Scheduled maintenance
      </h2>
      <Card>
        <CardContent className="p-0">
          {upcoming.map((w, i) => (
            <div key={w.id}>
              {i > 0 && <Separator />}
              <ListRow
                title={w.title}
                meta={
                  <>
                    {fmt(w.starts_at)} → {fmt(w.ends_at)}
                    {` · ${regionsLabel(w.regions)}`}
                    {w.components.length ? ` · ${w.components.length} component${w.components.length === 1 ? "" : "s"}` : ""}
                  </>
                }
                aside={
                  <Badge variant={w.status === "active" ? "default" : "outline"}>
                    {w.status === "active" ? "In progress" : "Scheduled"}
                  </Badge>
                }
              />
            </div>
          ))}
        </CardContent>
      </Card>
    </section>
  );
}
