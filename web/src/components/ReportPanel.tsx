import { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { fmtSeconds } from "@/lib/format";
import * as api from "@/lib/api";
import type { Report } from "@/lib/api";

export const PERIODS: { value: string; label: string }[] = [
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "90d", label: "Last 90 days" },
  { value: "all", label: "All time" },
];

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <Card>
      <CardContent className="py-4">
        <div className="text-2xl font-semibold tracking-tight">{value}</div>
        <div className="text-xs text-muted-foreground">{label}</div>
      </CardContent>
    </Card>
  );
}

export function ReportPanel({ period }: { period: string }) {
  const [report, setReport] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setErr(null);
    api
      .getReport(period)
      .then((r) => !cancelled && setReport(r))
      .catch((e) => !cancelled && setErr(String((e as Error).message)));
    return () => {
      cancelled = true;
    };
  }, [period]);

  return (
    <section className="mb-10">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h2 className="text-base font-semibold tracking-tight">Headline numbers</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            MTTR is time from declared to resolved. MTTA is time from declared to the first response: the move to identified, or else the first update after the opening one.
          </p>
        </div>
      </div>

      {err && <p className="text-sm text-muted-foreground">Error: {err}</p>}
      {!report && !err ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : report ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Metric label="Opened" value={report.opened} />
          <Metric label="Resolved" value={report.resolved} />
          <Metric label="Open now" value={report.open_now} />
          <Metric label="MTTR" value={fmtSeconds(report.mttr_seconds)} />
          <Metric label="MTTA" value={fmtSeconds(report.mtta_seconds)} />
          <Metric label="Action-item backlog" value={report.open_action_items} />
        </div>
      ) : null}
    </section>
  );
}
