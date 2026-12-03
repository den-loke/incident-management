import { EmptyState } from "@/components/ui/page";
import { useCallback, useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/form";
import * as api from "@/lib/api";
import type { FollowUp, HistoryIncident } from "@/types";
import { SEVERITY_LABEL, ROUTING_PATH_LABEL, INCIDENT_LABEL } from "@/types";

function fmt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function FollowUps() {
  const [items, setItems] = useState<FollowUp[]>([]);
  const [onlyOpen, setOnlyOpen] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback((open: boolean) => {
    api.fetchFollowUps(open).then(setItems).catch((e) => setErr(String((e as Error).message)));
  }, []);
  useEffect(() => load(onlyOpen), [load, onlyOpen]);

  return (
    <div className="mb-10">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h2 className="text-base font-semibold tracking-tight">Action items</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Fixes agreed in post-mortems so the same thing doesn’t happen again. Tick them off on the incident’s post-mortem.
          </p>
        </div>
        <Select className="h-8 w-auto" value={onlyOpen ? "open" : "all"} onChange={(e) => setOnlyOpen(e.target.value === "open")}>
          <option value="open">Outstanding</option>
          <option value="all">All</option>
        </Select>
      </div>
      <Card>
        <CardContent className="p-0">
          {err ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Error: {err}</p>
          ) : items.length === 0 ? (
            <EmptyState title={onlyOpen ? "Nothing outstanding" : "No action items yet"}>
              Action items are added in an incident’s post-mortem (open a resolved incident, then its Post-mortem section).
            </EmptyState>
          ) : (
            items.map((f, i) => (
              <div key={f.id}>
                {i > 0 && <Separator />}
                <div className="flex items-start justify-between gap-3 px-4 py-2 text-sm">
                  <div className="min-w-0">
                    <span className={f.done ? "line-through text-muted-foreground" : ""}>{f.description}</span>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {f.incident_name}
                      {f.owner ? ` · @${f.owner}` : ""}
                      {f.jira_key ? ` · ${f.jira_key}` : ""}
                    </div>
                  </div>
                  <Badge variant={f.done ? "outline" : "default"}>{f.done ? "Done" : "Open"}</Badge>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function History() {
  const [items, setItems] = useState<HistoryIncident[]>([]);
  const [severity, setSeverity] = useState("");
  const [path, setPath] = useState("");
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback((sev: string, rp: string) => {
    api.fetchHistory({ severity: sev || undefined, routing_path: rp || undefined })
      .then(setItems).catch((e) => setErr(String((e as Error).message)));
  }, []);
  useEffect(() => load(severity, path), [load, severity, path]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h2 className="text-base font-semibold tracking-tight">Incident history</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">Past incidents with how long they took, filterable by severity and audience.</p>
        </div>
        <div className="flex gap-2">
          <Select className="h-8 w-auto" value={severity} onChange={(e) => setSeverity(e.target.value)}>
            <option value="">All severities</option>
            <option value="sev1">SEV1</option>
            <option value="sev2">SEV2</option>
            <option value="sev3">SEV3</option>
          </Select>
          <Select className="h-8 w-auto" value={path} onChange={(e) => setPath(e.target.value)}>
            <option value="">All paths</option>
            <option value="internal">Internal</option>
            <option value="external">External</option>
            <option value="support">Support only</option>
          </Select>
        </div>
      </div>
      <Card>
        <CardContent className="p-0">
          {err ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Error: {err}</p>
          ) : items.length === 0 ? (
            <EmptyState title="No incidents match">Try “All severities” and “All paths”.</EmptyState>
          ) : (
            items.map((h, i) => (
              <div key={h.id}>
                {i > 0 && <Separator />}
                <div className="flex items-start justify-between gap-3 px-4 py-2 text-sm">
                  <div className="min-w-0">
                    <span className="truncate">{h.name}</span>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {h.status === "resolved" && h.resolved_at ? `resolved ${fmt(h.resolved_at)}` : `opened ${fmt(h.created_at)}`}
                      {h.has_postmortem ? " · post-mortem" : ""}
                      {h.open_action_items > 0 ? ` · ${h.open_action_items} open action(s)` : ""}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Badge variant="outline">{SEVERITY_LABEL[h.severity]}</Badge>
                    <Badge variant="outline">{ROUTING_PATH_LABEL[h.routing_path]}</Badge>
                    <Badge variant={h.status === "resolved" ? "outline" : "default"}>{INCIDENT_LABEL[h.status]}</Badge>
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

export function FollowUpsSection() {
  return (
    <>
      <FollowUps />
      <History />
    </>
  );
}
