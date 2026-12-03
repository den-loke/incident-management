import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { ComponentBadge, IncidentBadge } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { overallLine, fmt } from "@/components/incidentUi";
import { Link } from "@/lib/router";
import { regionsLabel } from "@/components/Regions";
import { EmptyState, PageHeader } from "@/components/ui/page";
import { cn } from "@/lib/utils";
import type { StatusResponse } from "@/types";
import { SEVERITY_LABEL } from "@/types";

export function StatusPageView({ data }: { data: StatusResponse }) {
  const active = data.incidents.filter((i) => i.status !== "resolved" && !i.is_drill);
  const line = overallLine(data.components, active.length > 0);
  const healthy = active.length === 0 && data.components.every((c) => c.status === "operational");

  return (
    <div className="space-y-10">
      <PageHeader
        title="Status"
        description="How our product is doing right now. Only people in our Slack workspace can see this page."
      />

      <Card>
        <CardContent className="flex items-center gap-3 p-6">
          <span className="relative flex h-3 w-3">
            {!healthy && (
              <span className={cn("absolute inline-flex h-full w-full animate-ping rounded-full opacity-60", active.length ? "bg-bad" : "bg-warn")} />
            )}
            <span className={cn("relative inline-flex h-3 w-3 rounded-full", healthy ? "bg-ok" : active.length ? "bg-bad" : "bg-warn")} />
          </span>
          <span className="text-lg font-semibold tracking-tight">{line}</span>
        </CardContent>
      </Card>

      <section>
        <h2 className="text-base font-semibold tracking-tight">Components</h2>
        <p className="mb-3 mt-0.5 text-sm text-muted-foreground">
          Each part of the product and its health. Scheduled maintenance changes these automatically; incidents are listed below and don’t change them yet.
        </p>
        <Card>
          <CardContent className="p-0">
            {data.components.length === 0 ? (
              <EmptyState title="No components set up">
                Components are a fixed list in code (a database migration), not something you add here. Ask an engineer
                to add one, or check the latest deploy has run its migrations.
              </EmptyState>
            ) : (
              data.components.map((c, i) => (
                <div key={c.id}>
                  {i > 0 && <Separator />}
                  <div className="flex items-center justify-between px-5 py-3.5">
                    <span className="text-sm font-medium">{c.name}</span>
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
                  <Link
                    to={`/incidents/${inc.id}`}
                    className="flex items-center justify-between px-5 py-3.5 transition-colors hover:bg-muted/50"
                  >
                    <span className="min-w-0">
                      <span className="truncate text-sm font-medium">{inc.name}</span>
                      <span className="ml-2 text-xs text-muted-foreground">
                        {SEVERITY_LABEL[inc.severity]} · {regionsLabel(inc.regions)} · opened {fmt(inc.created_at)}
                      </span>
                    </span>
                    <IncidentBadge status={inc.status} />
                  </Link>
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
              <div className="flex items-start justify-between gap-3 px-4 py-3 text-sm">
                <div className="min-w-0">
                  <span className="font-medium">{w.title}</span>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {fmt(w.starts_at)} → {fmt(w.ends_at)}
                    {` · ${regionsLabel(w.regions)}`}
                    {w.components.length ? ` · ${w.components.length} component${w.components.length === 1 ? "" : "s"}` : ""}
                  </div>
                </div>
                <Badge variant={w.status === "active" ? "default" : "outline"}>
                  {w.status === "active" ? "In progress" : "Scheduled"}
                </Badge>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    </section>
  );
}
