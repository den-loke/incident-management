import { useCallback, useEffect, useState } from "react";
import { fmt } from "@/lib/format";
import { useLive } from "@/lib/live";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Input, Select } from "@/components/ui/form";
import { EmptyState, Field, Section } from "@/components/ui/page";
import * as api from "@/lib/api";
import { sevCode } from "@/types";
import type { OncallSection, OncallOpenAlert, OncallEscalationPath, OncallEscalationEvent } from "@/types";
import { RosterEditor } from "@/components/RosterEditor";
import { fmtDuration } from "@/components/incidentUi";
import { ListRow } from "@/components/ui/list-row";
import { uname } from "@/lib/utils";
import { ackRefusalText, canAckAlert } from "@/lib/oncallAck";
import { overrideBlocked, overrideChoices, overrideErrorText, overridePick } from "@/lib/oncallOverride";

/** Schedules read better with the weekday. */
const fmtW = (iso: string) => fmt(iso, { weekday: true });

function AlertStatusBadge({ status }: { status: OncallOpenAlert["status"] }) {
  const label = status === "firing" ? "Firing" : status === "ack" ? "Acked" : "Resolved";
  return <Badge variant={status === "firing" ? "default" : "outline"}>{label}</Badge>;
}

function AlertRow({ alert, onChange, names }: { alert: OncallOpenAlert; onChange: () => void; names?: Record<string, string> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setErr(null);
    setNote(null);
    try {
      await fn();
      onChange();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ListRow
      className="py-4"
      title={alert.title}
      titleExtra={
        <>
          {alert.severity ? <Badge variant="outline">{sevCode(alert.severity)}</Badge> : null}
          <AlertStatusBadge status={alert.status} />
        </>
      }
      meta={<>Received {fmtW(alert.received_at)}</>}
      aside={
        <>
          {canAckAlert(alert) ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const out = await api.ackAlert(alert.id);
                  if (out.result === "ignored") setNote(ackRefusalText(out.reason));
                })
              }
            >
              {busy ? "…" : "Ack"}
            </Button>
          ) : alert.status === "firing" && alert.route === "external" ? (
            <span className="text-xs text-muted-foreground">Notice only, nobody paged</span>
          ) : null}
          {alert.incident_id ? (
            <span className="text-xs text-muted-foreground">Incident linked</span>
          ) : (
            <Button size="sm" disabled={busy} onClick={() => run(() => api.promoteAlert(alert.id))}>
              Create incident
            </Button>
          )}
        </>
      }
    >
      {alert.trail.length > 0 && (
        <ol className="mt-2 space-y-0.5 pl-1 text-xs text-muted-foreground">
          {alert.trail.map((t, i) => (
            <li key={i}>
              L{t.level} · {t.channel} · {fmtW(t.fired_at)}
              {t.delivery_status === "failed" ? " · delivery failed" : ""}
              {t.acked_at ? ` · acked by ${t.acked_by ? uname(t.acked_by, names) : "someone"}` : " · unacked"}
            </li>
          ))}
        </ol>
      )}
      {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
      {err && <p className="mt-1 text-xs text-muted-foreground">Error: {err}</p>}
    </ListRow>
  );
}

/** Cancel button on an override row in "Upcoming shifts". */
function CancelOverrideButton({ id, who, started, onDone }: { id: string; who: string; started: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function cancel() {
    const what = started
      ? `End ${who}’s override now? The normal rotation takes over straight away.`
      : `Cancel ${who}’s upcoming override?`;
    if (!window.confirm(what)) return;
    setBusy(true);
    setErr(null);
    try {
      await api.cancelOncallOverride(id);
      onDone();
    } catch (e) {
      const code = String((e as Error).message);
      setErr(code === "already_ended" ? "It has already ended." : code === "not_found" ? "It no longer exists." : code);
      onDone();
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="flex items-center gap-2">
      {err && <span className="text-xs text-bad">{err}</span>}
      <Button variant="ghost" size="sm" onClick={cancel} disabled={busy}>
        {busy ? "Cancelling…" : started ? "End now" : "Cancel"}
      </Button>
    </span>
  );
}

function OverrideDialog({
  section,
  onDone,
}: {
  section: OncallSection;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [responder, setResponder] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const choices = overrideChoices(section.responders);
  const picked = overridePick(choices, responder);
  const blocked = overrideBlocked(section.responders);
  const nameOf = (id: string, fallback: string) => section.user_names?.[id] ?? fallback;

  function openForm() {
    setResponder(choices[0]?.id ?? "");
    setErr(null);
    setOpen(true);
  }

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      // datetime-local yields local wall-clock without a zone; convert to ISO.
      await api.setOncallOverride(
        picked,
        new Date(startsAt).toISOString(),
        new Date(endsAt).toISOString(),
      );
      setOpen(false);
      setStartsAt("");
      setEndsAt("");
      onDone();
    } catch (e) {
      const code = String((e as Error).message);
      setErr(overrideErrorText(code));
      // The list on screen is out of date: reload it so they can pick again.
      if (code === "inactive_responder" || code === "unknown_responder") onDone();
    } finally {
      setBusy(false);
    }
  }

  const valid = picked && startsAt && endsAt && new Date(endsAt) > new Date(startsAt);

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={blocked !== undefined}
        title={blocked}
        onClick={openForm}
      >
        Set an override
      </Button>
      <Dialog open={open} onClose={() => !busy && setOpen(false)} title="Set an on-call override">
        <p className="mb-5 text-sm text-muted-foreground">
          Hand on-call to someone else for a set time, for example while the scheduled person is on leave. The
          normal rotation picks up again when the override ends.
        </p>
        <div className="space-y-4">
          <Field
            label="Who covers"
            hint={
              <>
                Only active people on the rotation are listed. To pick someone else, add them to the rotation first, or
                resume them if they are paused.
              </>
            }
          >
            <Select value={picked} onChange={(e) => setResponder(e.target.value)}>
              {!picked && (
                <option value="" disabled>
                  Pick someone
                </option>
              )}
              {choices.map((r) => (
                <option key={r.id} value={r.id}>
                  {nameOf(r.id, r.name)}
                </option>
              ))}
            </Select>
          </Field>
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
          {err && <p className="text-sm text-bad">Couldn’t save: {err}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={submit} disabled={busy || !valid}>
              {busy ? "Saving…" : "Set override"}
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

function EscalationPathDiagram({ path }: { path: OncallEscalationPath }) {
  // A fixed explainer, so it stays folded away until someone wants it (#218).
  return (
    <details className="group mb-10">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-base font-semibold tracking-tight [&::-webkit-details-marker]:hidden">
        <span className="text-muted-foreground transition-transform group-open:rotate-90" aria-hidden>›</span>
        Escalation path
        <span className="text-sm font-normal text-muted-foreground">how an unacknowledged alert escalates</span>
      </summary>
      <p className="mb-3 mt-2 max-w-2xl text-sm text-muted-foreground">
        {`What happens when nobody acknowledges an alert. Each level waits ${path.ack_timeout_minutes} minutes for an ack before moving on. Anyone on the rotation can ack to stop it. This ladder is fixed.`}
      </p>
      <Card>
        <CardContent className="p-0">
          {path.steps.map((s, i) => (
            <div key={s.level}>
              {i > 0 && <Separator />}
              <div className="px-4 py-2.5 text-sm">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{s.title}</span>
                  {s.wait_minutes && s.wait_minutes > 0 ? (
                    <Badge variant="outline">wait {s.wait_minutes}m</Badge>
                  ) : s.wait_minutes === null ? (
                    <Badge variant="outline">terminal</Badge>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">{s.detail}</p>
                {i < path.steps.length - 1 && <div className="mt-1 text-xs text-muted-foreground">↓</div>}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    </details>
  );
}

/** One notification within an alert's escalation sequence, oldest-first. */
function EscalationStep({
  event,
  prevFiredAt,
  names,
}: {
  event: OncallEscalationEvent;
  prevFiredAt: string | null;
  names?: Record<string, string>;
}) {
  // Explain WHY this level fired: the first is the initial page, later levels
  // fired because the previous one wasn't acked in time.
  const reason =
    prevFiredAt === null
      ? `Paged level ${event.level}`
      : `Escalated to level ${event.level} — no ack in time`;
  // Escalation cadence is minutes (the ack timeout), so surface any gap ≥ 1min —
  // finer than the incident-timeline gapLabel default (which is tuned for hours).
  const gapMs = prevFiredAt
    ? new Date(event.fired_at).getTime() - new Date(prevFiredAt).getTime()
    : 0;
  const gap = prevFiredAt && gapMs >= 60_000 ? fmtDuration(prevFiredAt, event.fired_at) : null;
  const dotClass = event.acked_at
    ? "bg-muted-foreground/40"
    : event.alert_status === "resolved"
      ? "bg-muted-foreground/40"
      : "bg-foreground";
  return (
    <li className="relative pl-5">
      {/* timeline dot (no vertical rule — house style: no side borders) */}
      <span className={`absolute left-0 top-1.5 h-2 w-2 rounded-full ${dotClass}`} />
      {gap ? (
        <p className="mb-0.5 text-xs italic text-muted-foreground">⏱ {gap} later</p>
      ) : null}
      <div className="text-sm">
        <span className="font-medium">{reason}</span>{" "}
        <span className="text-muted-foreground">via {event.channel}</span>
        {event.delivery_status === "failed" ? (
          <span className="ml-1.5 rounded bg-bad/10 px-1.5 py-0.5 text-xs font-medium text-bad">
            Failed
          </span>
        ) : event.delivery_status === "pending" ? (
          <span className="ml-1.5 text-xs text-muted-foreground">Sending…</span>
        ) : (
          <span className="ml-1.5 text-xs text-muted-foreground">Delivered</span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {fmtW(event.fired_at)}
        {event.acked_at
          ? ` · acked by ${event.acked_by ? uname(event.acked_by, names) : "someone"} (${fmtDuration(event.fired_at, event.acked_at)} to ack)`
          : " · awaiting ack"}
      </p>
    </li>
  );
}

/**
 * Escalations as a vertical TIMELINE grouped by alert (incident.io-style),
 * replacing the flat one-line log. Each alert's notifications read as a sequence
 * with "N later…" gap markers and per-level ack status. Presentation over the
 * escalation events we already store — the ladder itself stays hard-coded (see
 * EscalationPathDiagram). Per-notification delivery status (Delivered/Failed) is
 * a separate data gap, not surfaced here.
 */
export function EscalationTimeline({
  events,
  names,
}: {
  events: OncallEscalationEvent[];
  names?: Record<string, string>;
}) {
  // Group by alert, each group ordered oldest → newest by fired_at.
  const groups = new Map<string, OncallEscalationEvent[]>();
  for (const e of events) {
    const g = groups.get(e.alert_id) ?? [];
    g.push(e);
    groups.set(e.alert_id, g);
  }
  const ordered = [...groups.values()].map((g) =>
    [...g].sort((a, b) => a.fired_at.localeCompare(b.fired_at)),
  );
  // Newest alert-sequence first (by its latest event).
  ordered.sort((a, b) =>
    b[b.length - 1].fired_at.localeCompare(a[a.length - 1].fired_at),
  );

  return (
    <Section title="Escalations" description="Every page sent for recent alerts, and whether someone acknowledged it.">
      <Card>
        <CardContent className="p-0">
          {ordered.length === 0 ? (
            <EmptyState title="No escalations yet">When an alert pages someone, each step shows up here.</EmptyState>
          ) : (
            ordered.map((group, gi) => {
              const head = group[group.length - 1]; // latest event carries current status
              return (
                <div key={group[0].alert_id}>
                  {gi > 0 && <Separator />}
                  <div className="px-4 py-3">
                    <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                      <div className="min-w-0">
                        <span className="break-words text-sm font-medium [overflow-wrap:anywhere]">{head.alert_title}</span>
                        {head.incident_id ? (
                          <span className="ml-2 text-xs text-muted-foreground">incident linked</span>
                        ) : null}
                      </div>
                      <Badge variant={head.alert_status === "firing" ? "default" : "outline"}>
                        {head.alert_status === "firing"
                          ? "Firing"
                          : head.alert_status === "ack"
                            ? "Acked"
                            : "Resolved"}
                      </Badge>
                    </div>
                    <ol className="space-y-2.5">
                      {group.map((e, i) => (
                        <EscalationStep
                          key={e.id}
                          event={e}
                          prevFiredAt={i > 0 ? group[i - 1].fired_at : null}
                          names={names}
                        />
                      ))}
                    </ol>
                  </div>
                </div>
              );
            })
          )}
        </CardContent>
      </Card>
    </Section>
  );
}

export function OnCallSection() {
  const [section, setSection] = useState<OncallSection | null>(null);
  const [engineering, setEngineering] = useState<string[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .fetchOncall()
      .then((r) => {
        setSection(r);
        setErr(null);
      })
      .catch((e) => setErr(String((e as Error).message)));
    api
      .fetchTeams()
      .then((r) => setEngineering(r.teams.find((t) => t.key === "engineering")?.members ?? []))
      // A failed refresh keeps the last list; it is null only until one has loaded.
      .catch(() => {});
  }, []);

  // Reload with the app-wide refresh (#212); state is kept so nothing remounts.
  const { tick } = useLive();
  useEffect(() => load(), [load, tick]);

  // First load failed: say so and offer a retry instead of a blank page.
  if (err && !section) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm" role="alert">
        <span className="text-bad">Couldn’t load on-call: {err}</span>
        <Button variant="outline" size="sm" onClick={load}>
          Try again
        </Button>
      </div>
    );
  }
  if (!section) return <p className="text-sm text-muted-foreground">Loading…</p>;

  const names = section.user_names;
  const nameOf = (r: { id: string; name: string }) => names?.[r.id] ?? r.name;
  // Server-chosen current shift (overrides win); older payloads fall back to the first upcoming one.
  const current = section.current_shift ?? section.upcoming[0];

  return (
    <>
      {/* A failed refresh must not take away the Ack buttons (#781). */}
      {err && (
        <div className="mb-4 flex flex-wrap items-center gap-3 text-sm" role="alert">
          <span className="text-bad">Couldn’t refresh on-call (showing what last loaded): {err}</span>
          <Button variant="outline" size="sm" onClick={load}>
            Try again
          </Button>
        </div>
      )}
      <Section
        title="On call now"
        description="Gets paged first when an alert fires. Customer Support is always on and isn’t part of this rotation."
        action={<OverrideDialog section={section} onDone={load} />}
      >
        <Card>
          <CardContent className="grid gap-6 p-5 sm:grid-cols-2">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Now</p>
              {section.now ? (
                <>
                  <p className="mt-1 text-lg font-semibold">{nameOf(section.now)}</p>
                  {current ? (
                    <p className="text-sm text-muted-foreground">
                      until {fmtW(current.ends_at)}
                      {current.is_override ? " (override)" : ""}
                    </p>
                  ) : null}
                </>
              ) : (
                <>
                  <p className="mt-1 text-lg font-semibold">Nobody</p>
                  <p className="text-sm text-muted-foreground">Add someone to the rotation below.</p>
                </>
              )}
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Next</p>
              <p className="mt-1 text-lg font-semibold">{section.next ? nameOf(section.next) : "—"}</p>
              {section.next && section.next_at ? (
                <p className="text-sm text-muted-foreground">from {fmtW(section.next_at)}</p>
              ) : section.next && section.next_at === undefined && current ? (
                <p className="text-sm text-muted-foreground">from {fmtW(current.ends_at)}</p>
              ) : !section.next && section.now ? (
                <p className="text-sm text-muted-foreground">Only one person is on the rotation.</p>
              ) : null}
            </div>
          </CardContent>
        </Card>
      </Section>

      <RosterEditor
        responders={section.responders}
        names={names}
        onChange={load}
        rotation={section.rotation}
        engineeringMembers={engineering}
      />

      {section.upcoming.length > 0 && (
        <Section title="Upcoming shifts" description="The next few hand-overs, including any overrides.">
          <Card>
            <CardContent className="p-0">
              {section.upcoming.map((s, i) => (
                <div key={s.id}>
                  {i > 0 && <Separator />}
                  <ListRow
                    className="py-3"
                    title={names?.[s.responder] ?? s.responder_name ?? s.responder}
                    titleExtra={s.is_override ? <Badge variant="secondary">Override</Badge> : null}
                    aside={
                      <span className="flex items-center gap-3">
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {fmtW(s.starts_at)} → {fmtW(s.ends_at)}
                        </span>
                        {s.is_override ? (
                          <CancelOverrideButton
                            id={s.id}
                            who={names?.[s.responder] ?? s.responder_name ?? s.responder}
                            started={new Date(s.starts_at).getTime() <= Date.now()}
                            onDone={load}
                          />
                        ) : null}
                      </span>
                    }
                  />
                </div>
              ))}
            </CardContent>
          </Card>
        </Section>
      )}

      <Section
        title="Open alerts"
        description="Alerts from monitoring that are still firing or acknowledged. Ack one to stop it escalating, or turn it into an incident."
      >
        <Card>
          <CardContent className="p-0">
            {section.open_alerts.length === 0 ? (
              <EmptyState title="No open alerts">
                Alerts arrive from monitoring through the alerts API, Zendesk and partner checks, and page whoever is
                on call.
              </EmptyState>
            ) : (
              section.open_alerts.map((a, i) => (
                <div key={a.id}>
                  {i > 0 && <Separator />}
                  <AlertRow alert={a} onChange={load} names={names} />
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </Section>

      <EscalationTimeline events={section.escalation_events} names={names} />
      <EscalationPathDiagram path={section.path} />
    </>
  );
}
