import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { IncidentBadge, SeverityBadge } from "@/components/StatusBadge";
import { fmt, fmtDuration, sortBySeverity } from "@/components/incidentUi";
import { ListRow } from "@/components/ui/list-row";
import { regionsLabel } from "@/components/Regions";
import { EmptyState, PageHeader } from "@/components/ui/page";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import * as api from "@/lib/api";
import { Select } from "@/components/ui/form";
import type { Incident, StatusResponse } from "@/types";
import { responseLabel, SEVERITY_TIERS } from "@/types";
import { uname } from "@/lib/utils";
import { agoLabel } from "@/lib/live";
import { archivable, archiveQuestion, selectedToArchive, shownIncidents } from "@/lib/incidentList";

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

function Group({
  title,
  items,
  names,
  selected,
  onToggle,
}: {
  title: string;
  items: Incident[];
  names?: Record<string, string>;
  /** Multi-select for archiving (#624): only archivable rows get a box. */
  selected?: Set<string>;
  onToggle?: (id: string) => void;
}) {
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
              {selected && onToggle && archivable(inc) ? (
                <div className="flex items-center gap-2 pl-3">
                  <input
                    type="checkbox"
                    aria-label={`Select ${inc.id} to archive`}
                    checked={selected.has(inc.id)}
                    onChange={() => onToggle(inc.id)}
                  />
                  <div className="min-w-0 flex-1"><Row inc={inc} names={names} /></div>
                </div>
              ) : (
                <Row inc={inc} names={names} />
              )}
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
  const filtering = Boolean(severity || route || mine);
  // Archiving (#624): pick closed drills and force-closed incidents, or show the archived ones.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [archived, setArchived] = useState<Incident[] | null>(null);
  const [archivedErr, setArchivedErr] = useState<string | null>(null);
  const [archivedTry, setArchivedTry] = useState(0);
  const [archiveNote, setArchiveNote] = useState<string | null>(null);
  useEffect(() => {
    if (!showArchived) return;
    let live = true;
    setArchivedErr(null);
    api
      .fetchArchivedIncidents()
      .then((rows) => { if (live) setArchived(rows); })
      .catch((e) => { if (live) setArchivedErr(String((e as Error).message ?? e)); });
    return () => { live = false; };
  }, [showArchived, hidden, archivedTry]);
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const shown = shownIncidents(data.incidents, { severity, route, mine }, data.viewer.user_id, hidden);
  const toArchive = selectedToArchive(selected, [...shown.resolved, ...shown.drills]);
  const archiveSelected = async () => {
    const ids = toArchive;
    if (!window.confirm(archiveQuestion(ids))) return;
    try {
      const { results } = await api.archiveIncidents(ids);
      const done = results.filter((r) => r.ok).map((r) => r.incidentId);
      const failed = results.filter((r) => !r.ok);
      setHidden((prev) => new Set([...prev, ...done]));
      setSelected((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
      setArchiveNote(failed.length ? failed.map((f) => f.message ?? f.incidentId).join(" ") : `Archived ${done.length}.`);
    } catch (e) {
      setArchiveNote(e instanceof Error ? e.message : "Couldn't archive.");
    }
  };
  // Worst first, then longest open; the resolved list keeps the API's newest-first order.
  const active = sortBySeverity(shown.active);
  const { resolved, drills } = shown;
  return (
    <div className="space-y-10">
      <PageHeader
        title="Incidents"
        live
        description="Everything declared so far. Open one to post updates, change severity, resolve it or write the post-mortem."
        actions={
          <>
            {toArchive.length > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => void archiveSelected()}>
                Archive selected ({toArchive.length})
              </Button>
            ) : null}
            <label className="flex h-8 items-center gap-1.5 text-sm">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              Show archived
            </label>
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
          {archiveNote ? <p className="text-sm text-muted-foreground">{archiveNote}</p> : null}
          <Group title="Resolved" items={resolved} names={data.user_names} selected={selected} onToggle={toggle} />
          <Group title="Drills (E2E and practice)" items={drills} names={data.user_names} selected={selected} onToggle={toggle} />
          {showArchived ? (
            archivedErr ? (
              <p className="text-sm text-bad" role="alert">
                Couldn’t load archived incidents: {archivedErr}{" "}
                <button type="button" className="underline" onClick={() => setArchivedTry((n) => n + 1)}>
                  Try again
                </button>
              </p>
            ) : archived && archived.length ? (
              <Group title="Archived" items={archived} names={data.user_names} />
            ) : (
              <p className="text-sm text-muted-foreground">{archived ? "Nothing archived." : "Loading archived…"}</p>
            )
          ) : null}
        </>
      )}
    </div>
  );
}
