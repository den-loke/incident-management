import {
  fmt,
  deriveDurations,
  gapLabel,
  realIdentifiedAt,
} from "@/components/incidentUi";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { IncidentBadge, SeverityBadge } from "@/components/StatusBadge";
import { IncidentActions, PendingResolveBanner } from "@/components/IncidentActions";
import { PagingSection } from "@/components/PagingSection";
import { PostIncidentSection } from "@/components/PostIncidentSection";
import { Link } from "@/lib/router";
import { RegionPicker, regionsLabel } from "@/components/Regions";
import { activeRegions } from "@/types";
import { ComponentPicker, componentsLabel, pickableIds, type PickableComponent } from "@/components/ComponentPicker";
import type { IncidentFact, IncidentMaintenance, RegionId } from "@/types";
import { uname } from "@/lib/utils";
import { actorLabel } from "@/components/AuditSection";
import { SlackText } from "@/components/SlackText";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form";
import * as api from "@/lib/api";
import { sevCode } from "@/types";
import { UpdatedAgo } from "@/lib/live";
import { useState, type ReactNode } from "react";
import {
  ROLE_LABEL,

  RESPONSE_MEANING,
  responseFor,
  responseLabel,
  rolesFor,
  type Incident,
  type IncidentMessage,
  type IncidentRole,
  type IncidentUpdate,
  type StatusResponse,
} from "@/types";

/** A labelled value row in the Properties rail. */
function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-medium">{children}</span>
    </div>
  );
}

/** Round initials chip standing in for an avatar (no image source available). */
function Initials({ name }: { name: string }) {
  const initials = name
    .replace(/^@/, "")
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");
  return (
    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-muted text-[10px] font-semibold">
      {initials || "?"}
    </span>
  );
}

function JiraLinks({ incident, onChange }: { incident: Incident; onChange: () => void }) {
  const links = incident.external_links ?? [];
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [showLink, setShowLink] = useState(false);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      setKey("");
      setShowLink(false);
      onChange();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1.5 text-sm">
      <div className="text-xs font-medium text-muted-foreground">Jira</div>
      {links.length > 0 ? (
        <ul className="space-y-0.5">
          {links.map((l) => (
            <li key={l.id}>
              <a href={l.url} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:no-underline">
                {l.external_key} ↗
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">No Jira issue linked.</p>
      )}
      {incident.is_drill ? (
        // The server refuses Jira for drills (#317); don't offer buttons that can't work (#344).
        <p className="text-xs text-muted-foreground">Drills are not filed to Jira.</p>
      ) : (
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => run(() => api.createIncidentJira(incident.id))}>
          {busy ? "…" : "Create Jira issue"}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setShowLink((s) => !s)}>
          Link existing
        </Button>
      </div>
      )}
      {showLink && !incident.is_drill ? (
        <div className="flex items-center gap-2 pt-1">
          <Input value={key} placeholder="INC-42" onChange={(e) => setKey(e.target.value)} />
          <Button size="sm" disabled={busy || !key.trim()} onClick={() => run(() => api.linkIncidentJira(incident.id, key))}>
            Link
          </Button>
        </div>
      ) : null}
      {err ? <p className="text-xs text-muted-foreground">Error: {err}</p> : null}
    </div>
  );
}

function PropertiesRail({
  incident,
  names,
  onChange,
  allComponents,
  viewerId,
}: {
  incident: Incident;
  names?: Record<string, string>;
  onChange: () => void;
  allComponents: PickableComponent[];
  viewerId: string;
}) {
  const [claiming, setClaiming] = useState<string | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const claim = async (role: IncidentRole) => {
    setClaiming(role);
    setClaimError(null);
    try {
      await api.claimRole(incident.id, role);
      onChange();
    } catch (e) {
      setClaimError((e as Error).message);
    } finally {
      setClaiming(null);
    }
  };
  const d = deriveDurations(incident);
  const identifiedAt = realIdentifiedAt(incident);
  const byRole = new Map(incident.roles.map((r) => [r.role, r.slack_user_id]));
  const slackUrl = incident.channel
    ? (incident.channel_url ?? `https://slack.com/app_redirect?channel=${incident.channel}`)
    : null;

  return (
    <Card className="lg:sticky lg:top-4 h-fit">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">Properties</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <RegionsProp incident={incident} onChange={onChange} />
        <ComponentsProp incident={incident} all={allComponents} onChange={onChange} />
        <Separator />
        {/* Timestamps & durations */}
        <div>
          <StartedAtProp incident={incident} onChange={onChange} />
          <Prop label="Declared">{fmt(incident.created_at)}</Prop>
          {incident.declared_by ? <Prop label="Declared by">{actorLabel(incident.declared_by, names)}</Prop> : null}
          {identifiedAt ? <Prop label="Identified">{fmt(identifiedAt)}</Prop> : null}
          {incident.resolved_at ? (
            <Prop label="Resolved">{fmt(incident.resolved_at)}</Prop>
          ) : null}
          {incident.last_updated_at ? (
            <Prop label="Last updated">{fmt(incident.last_updated_at)}</Prop>
          ) : null}
        </div>
        <Separator />
        <div>
          <Prop label={incident.resolved_at ? "Incident duration" : "Open for"}>
            {d.total}
          </Prop>
          {d.timeToDetect ? <Prop label="Time to detect">{d.timeToDetect}</Prop> : null}
          <Prop label="Time to identify">{d.timeToIdentify ?? "—"}</Prop>
          <Prop label="Time to resolve">{d.timeToResolve ?? "—"}</Prop>
          {d.totalFromStart ? (
            <Prop label={incident.resolved_at ? "Since the problem started (total)" : "Since the problem started"}>{d.totalFromStart}</Prop>
          ) : null}
        </div>
        <Separator />
        {/* Roles */}
        <div className="space-y-1">
          {rolesFor(incident.routing_path, incident.severity).map((role) => {
            const uid = byRole.get(role);
            const mine = uid === viewerId;
            return (
              <div key={role} className="flex items-center justify-between gap-4 py-1 text-sm">
                <span className="text-muted-foreground">{ROLE_LABEL[role]}</span>
                <span className="flex items-center gap-2">
                  {uid ? (
                    <span className="flex items-center gap-1.5 font-medium">
                      <Initials name={uname(uid, names)} />
                      {mine ? "You" : uname(uid, names)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">unassigned</span>
                  )}
                  {!mine && incident.status !== "resolved" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={claiming !== null}
                      onClick={() => claim(role)}
                    >
                      {uid ? "Take over" : "Claim"}
                    </Button>
                  ) : null}
                </span>
              </div>
            );
          })}
          {claimError ? <p className="text-xs text-destructive">Couldn't update the role ({claimError}).</p> : null}
        </div>
        {/* Links */}
        {slackUrl ? (
          <>
            <Separator />
            <div className="space-y-1 text-sm">
              <a
                href={slackUrl}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2 hover:no-underline"
              >
                Slack channel ↗
              </a>
            </div>
          </>
        ) : null}
        <Separator />
        <JiraLinks incident={incident} onChange={onChange} />
      </CardContent>
    </Card>
  );
}

/** Affected regions, with an inline editor while the incident is open (resolved incidents are read-only, #312). */
function RegionsProp({ incident, onChange }: { incident: Incident; onChange: () => void }) {
  const open = incident.status !== "resolved";
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState<RegionId[]>(incident.regions ?? []);
  // The list the editor opened on, so Save sends only this person's change (#792).
  const [base, setBase] = useState<RegionId[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      await api.setIncidentRegions(incident.id, value, base);
      setEditing(false);
      onChange();
    } catch (e) {
      const msg = String((e as Error).message);
      setErr(msg === "resolved" ? "this incident was resolved, so regions can no longer be changed" : msg);
    } finally {
      setBusy(false);
    }
  }

  if (!editing) {
    return (
      <div className="flex items-baseline justify-between gap-4 text-sm">
        <span className="text-muted-foreground">Regions</span>
        <span className="flex items-baseline gap-2 text-right">
          <span className="font-medium">{regionsLabel(incident.regions)}</span>
          {open ? (
            <button
              type="button"
              className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              onClick={() => {
                // An archived region can't be picked again, so editing starts without it (#465).
                const start = (incident.regions ?? []).filter((id) => activeRegions().some((r) => r.id === id));
                setValue(start);
                setBase(start);
                setEditing(true);
              }}
            >
              Edit
            </button>
          ) : null}
        </span>
      </div>
    );
  }
  return (
    <div className="space-y-2 text-sm">
      <span className="text-muted-foreground">Regions affected</span>
      <RegionPicker value={value} onChange={setValue} disabled={busy} />
      {err && <p className="text-xs text-bad">Couldn’t save: {err}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(false)}>
          Cancel
        </Button>
        <Button size="sm" disabled={busy} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}

/** Affected status-page components; editable while the incident is open (#231). */
function ComponentsProp({
  incident,
  all,
  onChange,
}: {
  incident: Incident;
  all: PickableComponent[];
  onChange: () => void;
}) {
  const open = incident.status !== "resolved";
  const current = incident.components ?? [];
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState<string[]>(current);
  const [base, setBase] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      await api.setIncidentComponents(incident.id, value, base);
      setEditing(false);
      onChange();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  if (!editing) {
    return (
      <div className="mt-3 flex items-baseline justify-between gap-4 text-sm">
        <span className="shrink-0 text-muted-foreground">Components</span>
        <span className="flex items-baseline gap-2 text-right">
          <span className="font-medium">{componentsLabel(current, all)}</span>
          {open ? (
            <button
              type="button"
              className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              onClick={() => {
                const start = pickableIds(current, all);
                setValue(start);
                setBase(start);
                setEditing(true);
              }}
            >
              Edit
            </button>
          ) : null}
        </span>
      </div>
    );
  }
  return (
    <div className="mt-3 space-y-2 text-sm">
      <span className="text-muted-foreground">Components affected</span>
      <p className="text-xs text-muted-foreground">Ticked components show as degraded on the Status page while this is open.</p>
      <ComponentPicker all={all} value={value} onChange={setValue} disabled={busy} />
      {err && <p className="text-xs text-bad">Couldn’t save: {err}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(false)}>
          Cancel
        </Button>
        <Button size="sm" disabled={busy} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}

const TIMELINE_VIEW_KEY = "incident-timeline-view";
type TimelineView = "updates" | "everything";

function readView(): TimelineView {
  try {
    return localStorage.getItem(TIMELINE_VIEW_KEY) === "everything" ? "everything" : "updates";
  } catch {
    return "updates";
  }
}

/**
 * True when a channel message just repeats an update that is already in the
 * timeline (the bot echoes every update into the channel, and `update:` commands
 * arrive as a message too), so "Everything" never shows the same text twice.
 */
function isUpdateEcho(m: IncidentMessage, updates: IncidentUpdate[]): boolean {
  const text = m.text;
  const t = text.trim();
  return updates.some((u) => {
    const body = u.body.trim();
    if (!body) return false;
    // The bot wraps updates in its own words ("Status set to X: <body>"), so a bot
    // post containing even a short body is an echo; a person must match more closely.
    const minLen = m.kind === "bot" ? 4 : 12;
    return body.length >= minLen ? t.includes(body) : t === body || t.replace(/^update:\s*/i, "") === body;
  });
}

/** A Monitoring soak: when the team will check back before resolving. */
function SoakHint({ status, until }: { status: string; until?: string | null }) {
  if (status !== "monitoring" || !until) return null;
  const ended = Date.parse(until) <= Date.now();
  return (
    <p className="rounded-md bg-muted px-3 py-2 text-sm" aria-label="Monitoring soak">
      <span className="font-medium">{ended ? "Soak ended" : "Monitoring until"}</span> {fmt(until)}
      <span className="text-muted-foreground">
        {ended ? ". Resolve, or extend it from Slack." : ". I'll check back then."}
      </span>
    </p>
  );
}

/** One line per planned maintenance window that overlaps the incident, linking to the maintenance page. */
function MaintenanceHint({ windows }: { windows?: IncidentMaintenance[] }) {
  if (!windows?.length) return null;
  return (
    <ul className="space-y-1 rounded-md bg-muted px-3 py-2 text-sm" aria-label="Planned maintenance">
      {windows.map((w) => (
        <li key={w.id}>
          <span className="font-medium">{w.in_progress ? "Maintenance in progress:" : "Recent maintenance:"}</span>{" "}
          <Link to="/maintenance" className="underline underline-offset-2">
            {w.title}
          </Link>{" "}
          <span className="text-muted-foreground">
            ({w.in_progress ? `started ${fmt(w.starts_at)}` : `ended ${fmt(w.ends_at)}`})
          </span>
        </li>
      ))}
    </ul>
  );
}

type TimelineItem =
  | { kind: "update"; at: string; update: IncidentUpdate }
  | { kind: "message"; at: string; message: IncidentMessage }
  | { kind: "fact"; at: string; fact: IncidentFact }
  | { kind: "declared"; at: string }
  | { kind: "started"; at: string };

/** A backdated fact says it was added later (more than 5 minutes after it happened). */
function factAddedLater(f: IncidentFact): boolean {
  return Date.parse(f.added_at) - Date.parse(f.occurred_at) > 5 * 60 * 1000;
}

/** A datetime-local value for now, in the browser's zone. */
function localNow(): string {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

/** Closed and a drill or force closed: can be archived (#624). */
export function isArchivable(i: Incident): boolean {
  return i.status === "resolved" && (!!i.is_drill || !!i.force_closed_at);
}

/**
 * Archive or unarchive a closed drill or force-closed incident (#624). Archive
 * closes the Slack channel for everyone and takes it out of the lists; the
 * record stays here. Asks first.
 */
function ArchiveBar({ incident, names, onChange }: { incident: Incident; names?: Record<string, string>; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!incident.archived_at && !isArchivable(incident)) return null;
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't do that.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md bg-muted/50 px-3 py-2 text-sm" data-testid="archive-bar">
      {incident.archived_at ? (
        <>
          <span>
            Archived {fmt(incident.archived_at)}
            {incident.archived_by ? ` by ${actorLabel(incident.archived_by, names)}` : ""}. It's left out of the lists; nothing was deleted.
          </span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => api.unarchiveIncident(incident.id))}>Unarchive</Button>
        </>
      ) : (
        <>
          <span className="text-muted-foreground">Closed. Archive it to close its Slack channel and take it out of the lists.</span>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              if (window.confirm("Archive this incident? Its Slack channel is archived for everyone and it leaves the lists. Nothing is deleted, and it can be unarchived here.")) {
                void run(() => api.archiveIncident(incident.id));
              }
            }}
          >
            Archive
          </Button>
        </>
      )}
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
    </div>
  );
}

/** A datetime-local value for an ISO time, in the browser's zone. */
function localValue(iso: string): string {
  const d = new Date(iso);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

/**
 * When the problem really began (#606): optional, at or before the raise. The
 * raised time never changes; time to detect runs from this to the raise.
 */
function StartedAtProp({ incident, onChange }: { incident: Incident; onChange?: () => void }) {
  const [editing, setEditing] = useState(false);
  const [when, setWhen] = useState(() => localValue(incident.started_at ?? incident.created_at));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (value: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await api.setStartedAt(incident.id, value);
      setEditing(false);
      onChange?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save.");
    } finally {
      setBusy(false);
    }
  };
  if (!editing) {
    return (
      <Prop label="Problem started">
        <span className="flex items-baseline gap-2">
          {incident.started_at ? fmt(incident.started_at) : <span className="text-muted-foreground">Not set</span>}
          <button type="button" className="text-xs text-muted-foreground underline-offset-2 hover:underline" onClick={() => { setWhen(localValue(incident.started_at ?? incident.created_at)); setEditing(true); }}>
            {incident.started_at ? "Change" : "Set"}
          </button>
        </span>
      </Prop>
    );
  }
  return (
    <form className="space-y-2 py-1" onSubmit={(e) => { e.preventDefault(); void save(new Date(when).toISOString()); }} data-testid="started-at-form">
      <p className="text-xs text-muted-foreground">When the problem really began, at or before when the incident was raised.</p>
      <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} max={localValue(incident.created_at)} aria-label="Problem started" required />
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || !when}>Save</Button>
        {incident.started_at ? <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void save(null)}>Clear</Button> : null}
        <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </form>
  );
}

/**
 * Record a fact at the time it happened (#600): not an update, so it changes
 * no status and posts nothing in Slack. The time is the browser's local time.
 */
function AddFactForm({ incidentId, onDone }: { incidentId: string; onDone?: () => void }) {
  const [openForm, setOpenForm] = useState(false);
  const [when, setWhen] = useState(localNow);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!openForm) {
    return (
      <Button variant="ghost" size="sm" onClick={() => { setWhen(localNow()); setOpenForm(true); }}>
        Add a fact
      </Button>
    );
  }
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.addFact(incidentId, new Date(when).toISOString(), text);
      setText("");
      setOpenForm(false);
      onDone?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't add the fact.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-2 rounded-md bg-muted/50 p-3"
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
      data-testid="add-fact-form"
    >
      <p className="text-xs text-muted-foreground">
        Something that happened at a specific time, e.g. when errors started. It goes on the timeline at that time; it
        doesn't change the status or post in Slack.
      </p>
      <div className="flex flex-wrap gap-2">
        <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="w-auto" aria-label="When it happened" required />
        <Input value={text} onChange={(e) => setText(e.target.value)} maxLength={500} placeholder="Checkout errors started climbing" className="min-w-0 flex-1" aria-label="What happened" required />
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || !text.trim() || !when}>Add fact</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpenForm(false)}>Cancel</Button>
      </div>
    </form>
  );
}

/** One timeline, newest first: updates by default, plus the channel conversation on request (#220). */
function IncidentTimeline({ incident, names, onChange }: { incident: Incident; names?: Record<string, string>; onChange?: () => void }) {
  const [view, setView] = useState<TimelineView>(readView);
  const choose = (v: TimelineView) => {
    setView(v);
    try {
      localStorage.setItem(TIMELINE_VIEW_KEY, v);
    } catch {
      /* remembering the choice is a convenience only */
    }
  };
  const updates = incident.updates;
  const items: TimelineItem[] = updates.map((u) => ({ kind: "update", at: u.created_at, update: u }));
  // Facts sit at the time they happened, which may be before the declare (#600).
  for (const f of incident.facts ?? []) items.push({ kind: "fact", at: f.occurred_at, fact: f });
  items.push({ kind: "declared", at: incident.created_at });
  if (incident.started_at) items.push({ kind: "started", at: incident.started_at });
  let chatCount = 0;
  for (const m of incident.messages ?? []) {
    if (isUpdateEcho(m, updates)) continue;
    chatCount++;
    if (view === "everything") items.push({ kind: "message", at: m.created_at, message: m });
  }
  // Newest first; at the same instant the declare sits below (it came first).
  const tie = (k: TimelineItem["kind"]) => (k === "started" ? 2 : k === "declared" ? 1 : 0);
  items.sort((a, b) => b.at.localeCompare(a.at) || tie(a.kind) - tie(b.kind));

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-3 space-y-0 pb-2">
        <CardTitle className="text-sm">Timeline</CardTitle>
        {chatCount > 0 ? (
          <div className="flex rounded-md bg-muted p-0.5" role="group" aria-label="Timeline view">
            {(["updates", "everything"] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => choose(v)}
                aria-pressed={view === v}
                className={`rounded px-2.5 py-1 text-xs font-medium ${
                  view === v ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {v === "updates" ? "Updates" : `Everything (${updates.length + chatCount})`}
              </button>
            ))}
          </div>
        ) : null}
      </CardHeader>
      <CardContent>
        <div className="-mt-1 mb-3">
          <AddFactForm incidentId={incident.id} onDone={onChange} />
        </div>
        <ol className="space-y-4">
            {items.map((item, i) => {
              if (item.kind === "declared") {
                return (
                  <li key="declared" className="space-y-1" data-testid="timeline-declared">
                    <div className="flex items-center gap-2">
                      <Badge variant="outline">Declared</Badge>
                      <time className="text-xs text-muted-foreground">{fmt(incident.created_at)}</time>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {incident.declared_by ? `Declared by ${actorLabel(incident.declared_by, names)}` : "Incident declared"}
                      {/* The declare-time severity, not the live one (#447); unknown → leave it out. */}
                      {incident.declared_severity ? ` as ${sevCode(incident.declared_severity)}` : ""}.
                      {updates.length === 0 ? " No updates posted yet." : ""}
                    </p>
                  </li>
                );
              }
              if (item.kind === "started") {
                return (
                  <li key="started" className="space-y-1" data-testid="timeline-started">
                    <div className="flex items-center gap-2">
                      <Badge variant="outline">Problem started</Badge>
                      <time className="text-xs text-muted-foreground">{fmt(item.at)}</time>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      When the problem began{incident.started_at_by ? `, set by ${actorLabel(incident.started_at_by, names)}` : ""}.
                    </p>
                  </li>
                );
              }
              if (item.kind === "fact") {
                const f = item.fact;
                return (
                  <li key={`f-${f.id}`} className="space-y-1" data-testid="timeline-fact">
                    <div className="flex items-center gap-2">
                      <Badge variant="outline">Fact</Badge>
                      <time className="text-xs text-muted-foreground">{fmt(f.occurred_at)}</time>
                    </div>
                    <p className="text-sm"><SlackText text={f.body} names={names} /></p>
                    <p className="text-xs text-muted-foreground">
                      Added by {actorLabel(f.added_by, names)}
                      {factAddedLater(f) ? `, later at ${fmt(f.added_at)}` : ""}
                    </p>
                  </li>
                );
              }
              if (item.kind === "message") {
                const m = item.message;
                return (
                  <li key={`m-${m.id}`} className="space-y-0.5 text-sm">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {m.kind === "bot" ? "bot" : m.slack_user_id ? uname(m.slack_user_id, names).replace(/^@/, "") : "someone"}
                      </span>
                      <time>{fmt(m.created_at)}</time>
                    </div>
                    <div className={m.kind === "bot" ? "text-muted-foreground" : ""}>
                      <SlackText text={m.text} names={names} />
                    </div>
                  </li>
                );
              }
              const u = item.update;
              // A long silence before the next-newer update gets a marker (Updates view only).
              const newer = view === "updates" ? items[i - 1] : undefined;
              const gap = newer && newer.kind === "update" ? gapLabel(newer.at, u.created_at) : null;
              return (
                <li key={`u-${u.id}`} className="space-y-1">
                  {gap ? <p className="pb-1 text-xs italic text-muted-foreground">⏱ {gap}</p> : null}
                  <div className="flex items-center gap-2">
                    <IncidentBadge status={u.status} />
                    <time className="text-xs text-muted-foreground">{fmt(u.created_at)}</time>
                  </div>
                  <p className="text-sm"><SlackText text={u.body} names={names} /></p>
                </li>
              );
            })}
        </ol>
      </CardContent>
    </Card>
  );
}

/**
 * Shown on every drill: says it is practice, and offers the drill page (#317).
 */
function DrillBanner({ incidentId, open }: { incidentId: string; open: boolean }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  async function page() {
    setBusy(true);
    setMsg(null);
    try {
      await api.pageDrillOnCall(incidentId);
      setMsg("Paging the drill on-call now. Watch the drill’s Slack channel.");
    } catch (e) {
      setMsg(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div role="status" className="rounded-lg bg-muted/60 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          <strong>This is a drill.</strong> Only the drill teams are invited or paged, and nothing goes to Statuspage
          or Jira.
        </span>
        {open ? (
          <Button size="sm" variant="outline" onClick={page} disabled={busy}>
            {busy ? "Paging…" : "Page the drill on-call"}
          </Button>
        ) : null}
      </div>
      {msg ? <p className="mt-2 text-muted-foreground">{msg}</p> : null}
    </div>
  );
}

export function IncidentDetailPage({
  id,
  data,
  onChange,
}: {
  id: string;
  data: StatusResponse;
  onChange: () => void;
}) {
  const incident = data.incidents.find((i) => i.id === id);
  const open = incident ? incident.status !== "resolved" : false;
  const pending = incident?.pending_resolution
    ? { requested_by: incident.pending_resolution.requested_by, note: incident.pending_resolution.note }
    : null;
  return (
    // Extra bottom padding on phones so the pinned action bar never covers content (#211).
    <div className={`space-y-4 ${open ? "max-sm:pb-20" : ""}`}>
      {incident && open && pending ? (
        <PendingResolveBanner incidentId={incident.id} pending={pending} onDone={onChange} names={data.user_names} />
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <Link to="/incidents" className="text-sm text-muted-foreground hover:text-foreground">
          ← All incidents
        </Link>
        <UpdatedAgo />
      </div>
      {!incident ? (
        <p className="text-sm text-muted-foreground">
          Incident not found. It may have been removed, or the link is stale.
        </p>
      ) : (
        <>
          {/* Header */}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h1 className="text-xl font-semibold">{incident.name}</h1>
            <div className="flex items-center gap-2">
              <SeverityBadge severity={incident.severity} />
              <Badge variant="outline" title={RESPONSE_MEANING[responseFor(incident.routing_path, incident.severity)]}>
                {responseLabel(incident.routing_path, incident.severity)}
              </Badge>
              <IncidentBadge status={incident.status} forceClosed={!!incident.force_closed_at} />
            </div>
          </div>

          {incident.is_drill ? <DrillBanner incidentId={incident.id} open={open} /> : null}
          <SoakHint status={incident.status} until={incident.monitoring_until} />
          <ArchiveBar incident={incident} names={data.user_names} onChange={onChange} />
          <MaintenanceHint windows={incident.maintenance} />

          {open ? (
            <IncidentActions
              incidentId={incident.id}
              severity={incident.severity}
              routingPath={incident.routing_path}
              status={incident.status}
              drill={!!incident.is_drill}
              pending={pending}
              onDone={onChange}
              pinOnPhone
            />
          ) : null}

          {/* Two-column: timeline (main) + properties rail (side). */}
          <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
            <div className="space-y-4">
              <PagingSection incidentId={incident.id} refreshKey={incident.updates.length} />
              <IncidentTimeline incident={incident} names={data.user_names} onChange={onChange} />
              {incident.force_closed_at ? (
                // Force closed (#557): no post-mortem, and out of metrics.
                <Card>
                  <CardContent className="pt-6 text-sm">
                    <p className="font-medium">This incident was force closed.</p>
                    <p className="text-muted-foreground">
                      Closed without a second person, so it has no post-mortem and is left out of metrics.
                    </p>
                  </CardContent>
                </Card>
              ) : incident.status === "resolved" ? (
                <Card>
                  <CardContent className="pt-6">
                    <PostIncidentSection incidentId={incident.id} timeline={incident.updates} />
                  </CardContent>
                </Card>
              ) : null}
            </div>
            <PropertiesRail incident={incident} names={data.user_names} onChange={onChange} allComponents={data.components} viewerId={data.viewer.user_id} />
          </div>
        </>
      )}
    </div>
  );
}
