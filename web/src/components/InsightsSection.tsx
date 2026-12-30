import { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import * as api from "@/lib/api";
import { startLoad } from "@/lib/load";
import type { Insights, InsightsBucket } from "@/types";
import { SEVERITY_LABEL, ROUTING_PATH_LABEL, type IncidentSeverity, type RoutingPath } from "@/types";

function labelFor(kind: "severity" | "path", key: string): string {
  if (kind === "severity") return SEVERITY_LABEL[key as IncidentSeverity] ?? key;
  if (kind === "path") return ROUTING_PATH_LABEL[key as RoutingPath] ?? key;
  return key;
}

/** A minimal monochrome horizontal bar row (no chart lib). */
function Bar({ label, value, max, suffix }: { label: string; value: number; max: number; suffix?: string }) {
  const pct = max > 0 ? Math.round((value / max) * 100) : 0;
  return (
    <div className="flex items-center gap-3 py-1 text-sm">
      <span className="w-28 shrink-0 text-muted-foreground">{label}</span>
      <div className="relative h-4 flex-1 rounded bg-muted">
        <div className="absolute inset-y-0 left-0 rounded bg-foreground" style={{ width: `${pct}%` }} />
      </div>
      <span className="w-16 shrink-0 text-right tabular-nums">{value}{suffix ?? ""}</span>
    </div>
  );
}

function BucketChart({ title, kind, buckets }: { title: string; kind: "severity" | "path"; buckets: InsightsBucket[] }) {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      {buckets.map((b) => (
        <Bar key={b.key} label={labelFor(kind, b.key)} value={b.count} max={max} />
      ))}
    </div>
  );
}

export function InsightsSection({ period }: { period: string }) {
  const [data, setData] = useState<Insights | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setErr(null);
    return startLoad(
      () => api.fetchInsights(period),
      setData,
      (message) => {
        setData(null);
        setErr(message);
      },
    );
  }, [period]);

  if (err) {
    return (
      <section className="mb-10">
        <h2 className="mb-3 text-base font-semibold tracking-tight">Trends</h2>
        <Card><CardContent className="py-4 text-sm text-muted-foreground">Couldn’t load insights: {err}</CardContent></Card>
      </section>
    );
  }
  if (!data) return null;

  const monthMax = Math.max(1, ...data.by_month.map((m) => Math.max(m.opened, m.resolved)));

  return (
    <section className="mb-10">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h2 className="text-base font-semibold tracking-tight">Trends</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">How incidents break down by severity and audience, and how fast we resolve them.</p>
        </div>
      </div>

      <Card className="mb-3">
        <CardContent className="grid gap-6 py-4 sm:grid-cols-2">
          <BucketChart title="By severity" kind="severity" buckets={data.by_severity} />
          <BucketChart title="By routing path" kind="path" buckets={data.by_routing_path} />
        </CardContent>
      </Card>

      <Card>
        <CardContent className="py-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">Monthly trend</h3>
            <span className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-foreground" />Opened</span>
              <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-muted-foreground" />Resolved</span>
            </span>
          </div>
          {data.by_month.length === 0 ? (
            <p className="text-sm text-muted-foreground">No incidents in this window.</p>
          ) : (
            data.by_month.map((m) => (
              <div key={m.month} className="py-1 text-sm">
                <div className="mb-0.5 flex justify-between text-xs text-muted-foreground">
                  <span>{m.month}</span>
                  <span className="tabular-nums">{m.opened} opened · {m.resolved} resolved</span>
                </div>
                <div className="flex gap-1">
                  <div className="h-3 rounded bg-foreground" style={{ width: `${(m.opened / monthMax) * 50}%` }} title={`${m.opened} opened`} />
                  <div className="h-3 rounded bg-muted-foreground" style={{ width: `${(m.resolved / monthMax) * 50}%` }} title={`${m.resolved} resolved`} />
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </section>
  );
}
