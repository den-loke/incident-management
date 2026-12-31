import { useState } from "react";
import { fmt } from "@/lib/format";
import { EmptyState, Field } from "@/components/ui/page";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/form";
import * as api from "@/lib/api";
import type { Component, MaintenanceWindow, RegionId } from "@/types";
import { RegionPicker, regionsLabel } from "@/components/Regions";
import { MAINTENANCE_LABEL } from "@/types";

/** Schedules read better with the weekday. */
const fmtW = (iso: string) => fmt(iso, { weekday: true });

function ScheduleDialog({ onDone, components }: { onDone: () => void; components: Component[] }) {
  // Archived components can't be picked (#465).
  const all = components.filter((c) => !c.archived_at);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [regions, setRegions] = useState<RegionId[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const valid = title.trim() && startsAt && endsAt && new Date(endsAt) > new Date(startsAt);

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      await api.scheduleMaintenance({
        title: title.trim(),
        body: body.trim() || undefined,
        components: picked,
        regions,
        starts_at: new Date(startsAt).toISOString(),
        ends_at: new Date(endsAt).toISOString(),
      });
      setOpen(false);
      setTitle("");
      setBody("");
      setStartsAt("");
      setEndsAt("");
      setPicked([]);
      setRegions([]);
      onDone();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Schedule maintenance
      </Button>
      <Dialog open={open} onClose={() => !busy && setOpen(false)} title="Schedule maintenance">
        <p className="mb-5 text-sm text-muted-foreground">
          Planned work that may affect customers. It shows on the Status page, and the components you tick are marked
          “Under maintenance” for the window.
        </p>
        <div className="space-y-4">
          <Field label="Title">
            <Input autoFocus placeholder="e.g. Database upgrade" value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Details (optional)" hint="What’s happening and what people might notice.">
            <Textarea value={body} onChange={(e) => setBody(e.target.value)} />
          </Field>
          <Field label="Affected regions" hint="Most work only touches one region. Leave on “All regions” if it affects every one.">
            <RegionPicker value={regions} onChange={setRegions} disabled={busy} />
          </Field>
          <div className="space-y-1.5">
            <span className="text-sm font-medium">Affected components</span>
            {all.length === 0 ? (
              <p className="text-xs text-muted-foreground">No components are set up, so nothing will be marked.</p>
            ) : (
              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
                {all.map((c) => (
                  <label key={c.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-primary"
                      checked={picked.includes(c.id)}
                      onChange={(e) =>
                        setPicked((p) => (e.target.checked ? [...p, c.id] : p.filter((x) => x !== c.id)))
                      }
                    />
                    {c.name}
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Starts">
              <Input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
            </Field>
            <Field label="Ends">
              <Input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
            </Field>
          </div>
          <p className="text-xs text-muted-foreground">
            Times are in your browser’s time zone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
          </p>
          {err && <p className="text-sm text-bad">Couldn’t schedule: {err}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button onClick={submit} disabled={busy || !valid}>{busy ? "Scheduling…" : "Schedule"}</Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

export function MaintenanceSection({
  windows,
  components = [],
  onChange,
}: {
  windows: MaintenanceWindow[];
  components?: Component[];
  onChange: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [cancelErr, setCancelErr] = useState<string | null>(null);
  const visible = windows.filter((w) => w.status === "scheduled" || w.status === "active");

  async function cancel(id: string) {
    setBusyId(id);
    setCancelErr(null);
    try {
      await api.cancelMaintenance(id);
      onChange();
    } catch (e) {
      setCancelErr(String((e as Error).message ?? e));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="mb-10">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h2 className="text-base font-semibold tracking-tight">Upcoming and in progress</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Affected components switch to “Under maintenance” when a window starts and back to operational when it
            ends. Cancelling restores them straight away.
          </p>
        </div>
        <ScheduleDialog onDone={onChange} components={components} />
      </div>
      {cancelErr && (
        <p className="mb-3 text-sm text-bad" role="alert">
          Couldn’t cancel: {cancelErr}. The window is unchanged.
        </p>
      )}
      <Card>
        <CardContent className="p-0">
          {visible.length === 0 ? (
            <EmptyState title="No maintenance scheduled">
              Use “Schedule maintenance” to plan downtime, for example a database upgrade. It shows on the Status page
              while it’s coming up and while it runs.
            </EmptyState>
          ) : (
            visible.map((w, i) => (
              <div key={w.id}>
                {i > 0 && <Separator />}
                <div className="flex items-start justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{w.title}</span>
                      <Badge variant={w.status === "active" ? "default" : "outline"}>{MAINTENANCE_LABEL[w.status]}</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">{fmtW(w.starts_at)} → {fmtW(w.ends_at)} · {regionsLabel(w.regions)}</p>
                    {w.body ? <p className="mt-1 text-sm">{w.body}</p> : null}
                  </div>
                  <Button variant="ghost" size="sm" disabled={busyId === w.id} onClick={() => cancel(w.id)}>
                    {busyId === w.id ? "…" : "Cancel"}
                  </Button>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </section>
  );
}
