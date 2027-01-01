import { Siren } from "lucide-react";
import { Field } from "@/components/ui/page";
import { RegionPicker } from "@/components/Regions";
import { ComponentPicker, type PickableComponent } from "@/components/ComponentPicker";
import { APP_MODE, FORCE_CLOSE_REASONS, type RegionId } from "@/types";
import { useEffect, useState } from "react";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input, Select, Textarea } from "@/components/ui/form";
import * as api from "@/lib/api";
import { uname } from "@/lib/utils";
import {
  FULL_RESPONSE_REQUIRED,
  INCIDENT_LABEL,
  RESPONSE_LABEL,
  RESPONSE_MEANING,
  ROUTE_REASON_LABEL,
  needsFullResponse,
  responseFor,
  responseLabel,
  type IncidentSeverity,
  type IncidentStatus,
  type RoutingPath,
  SEVERITY_TIERS,
  severityDefinition,
} from "@/types";

const OPEN_STATUSES: IncidentStatus[] = ["investigating", "identified", "monitoring"];

import { startingStatus } from "@/lib/format";

function ErrorLine({ msg }: { msg: string | null }) {
  if (!msg) return null;
  return <p className="mb-3 text-sm text-muted-foreground">Error: {msg}</p>;
}

/**
 * The Declare-incident form as a CONTROLLED dialog. Both the header button and
 * the ⌘K command palette drive this same modal (single path), so there is no
 * duplicated declare form. Callers own the `open` state.
 */
export function DeclareIncidentDialog({
  open,
  onClose,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const [severity, setSeverity] = useState("sev2");
  const [routingPath, setRoutingPath] = useState("internal");
  const [regions, setRegions] = useState<RegionId[]>([]);
  const [components, setComponents] = useState<string[]>([]);
  const [allComponents, setAllComponents] = useState<PickableComponent[]>([]);
  // Drills-only mode (#547): every declare is a drill, and the box can't be unticked.
  const [drill, setDrill] = useState(APP_MODE.drillsOnly);
  const [page, setPage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!open || allComponents.length) return;
    api.fetchStatus().then((s) => setAllComponents(s.components)).catch(() => {});
  }, [open, allComponents.length]);
  // Hint lines come from the same fixed criteria as the Decision guide (#215).
  const [flow, setFlow] = useState<api.DecisionFlow | null>(null);
  useEffect(() => {
    if (!open || flow) return;
    api.fetchDecisionFlow().then(setFlow).catch(() => {});
  }, [open, flow]);
  // The team's own definition of the tier (#383), else the decision guide's headline.
  const sevHint = severityDefinition(severity) ?? flow?.severity.find((c) => c.severity === severity)?.headline;
  const routeHint = flow?.routing.find((r) => r.path === routingPath)?.headline;

  function reset() {
    setName("");
    setBody("");
    setSeverity("sev2");
    setRoutingPath("internal");
    setRegions([]);
    setComponents([]);
    setDrill(APP_MODE.drillsOnly);
    setPage(false);
    setErr(null);
  }

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      const warning = await api.declareIncident(name.trim(), body.trim() || undefined, severity, routingPath, regions, components, drill ? { page } : undefined);
      if (warning) {
        // Open, but Slack couldn't create the channel (#685). Keep the title, so
        // Declare again retries the channel.
        setErr(warning);
        onDone();
        return;
      }
      reset();
      onClose();
      onDone();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={() => !busy && onClose()} title={drill ? "Start a drill" : "Declare incident"}>
      <ErrorLine msg={err} />
      <div className="space-y-3">
        <div className="rounded-lg bg-muted/60 p-3 text-sm">
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={drill} disabled={busy || APP_MODE.drillsOnly} onChange={(e) => setDrill(e.target.checked)} />
            <span>
              <span className="font-medium">This is a drill</span>
              <span className="block text-xs text-muted-foreground">
                Practice only. It involves the drill teams, never the real ones, and nothing goes to Statuspage or Jira.
                {APP_MODE.drillsOnly && " This workspace runs drills only, so every incident here is a drill."}
              </span>
            </span>
          </label>
          {drill && (
            <label className="mt-2 flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={page} disabled={busy} onChange={(e) => setPage(e.target.checked)} />
              <span>
                <span className="font-medium">Page the drill on-call</span>
                <span className="block text-xs text-muted-foreground">
                  Sends a real page to whoever is next on Drill Engineering: Slack, then a text and a phone call if they don’t answer.
                </span>
              </span>
            </label>
          )}
        </div>
        <Field label="Incident name">
          <Input
            autoFocus
            placeholder="e.g. Checkout returning 500s"
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <div className="space-y-1.5">
          <Field label="Severity" hint={sevHint}>
            <Select value={severity} onChange={(e) => setSeverity(e.target.value)}>
              {SEVERITY_TIERS.map((t) => (
                <option key={t.value} value={t.value} title={t.full}>{`${t.label} · ${t.marker}`}</option>
              ))}
            </Select>
          </Field>
          <p className="text-xs text-muted-foreground">
            Not sure?{" "}
            <Link
              to="/decision-guide"
              onClick={onClose}
              className="font-medium text-foreground underline underline-offset-4"
            >
              Open the decision guide
            </Link>
          </p>
        </div>
        <Field
          label="Response"
          hint={`${responseLabel(routingPath as RoutingPath, severity as IncidentSeverity)}: ${
            RESPONSE_MEANING[responseFor(routingPath as RoutingPath, severity as IncidentSeverity)]
          }${needsFullResponse(severity as IncidentSeverity) && routingPath !== "internal" ? ` ${FULL_RESPONSE_REQUIRED}` : ""}${routeHint ? ` ${routeHint}` : ""}`}
        >
          <Select value={routingPath} onChange={(e) => setRoutingPath(e.target.value)}>
            <option value="internal">{RESPONSE_LABEL.full}</option>
            <option value="external">{RESPONSE_LABEL.support_led} · {ROUTE_REASON_LABEL.external}</option>
            <option value="support">{RESPONSE_LABEL.support_led} · {ROUTE_REASON_LABEL.support}</option>
          </Select>
        </Field>
        <Field label="Affected regions" hint="Leave on “All regions” if you’re not sure. You can change it later.">
          <RegionPicker value={regions} onChange={setRegions} disabled={busy} />
        </Field>
        <Field label="Affected components (optional)" hint="Ticked components show as degraded on the Status page while this incident is open.">
          <ComponentPicker all={allComponents} value={components} onChange={setComponents} disabled={busy} />
        </Field>
        <Field label="First update (optional)">
          <Textarea maxLength={10000} value={body} onChange={(e) => setBody(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={submit} disabled={busy || !name.trim()}>
            {busy ? (drill ? "Starting…" : "Declaring…") : drill ? "Start drill" : "Declare"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export function DeclareIncidentButton({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {/* Short label under sm so the phone top bar fits (#199). */}
      <Button onClick={() => setOpen(true)} aria-label={APP_MODE.drillsOnly ? "Start a drill" : "Declare incident"}>
        <Siren className="h-4 w-4" aria-hidden />
        <span className="sm:hidden">{APP_MODE.drillsOnly ? "Drill" : "Declare"}</span>
        <span className="hidden sm:inline">{APP_MODE.drillsOnly ? "Start a drill" : "Declare incident"}</span>
      </Button>
      <DeclareIncidentDialog open={open} onClose={() => setOpen(false)} onDone={onDone} />
    </>
  );
}

/**
 * A pending two-person resolve, as a banner at the very top of the incident
 * page (#211): the person who has to act sees it first, however long the
 * timeline below is.
 */
export function PendingResolveBanner({
  incidentId,
  pending,
  onDone,
  names,
}: {
  incidentId: string;
  pending: { requested_by: string; note: string | null };
  onDone: () => void;
  names?: Record<string, string>;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function confirm() {
    setBusy(true);
    setErr(null);
    try {
      await api.confirmResolve(incidentId);
      onDone();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div role="status" className="rounded-lg border bg-muted/60 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          <strong>Resolve requested</strong> by {uname(pending.requested_by.replace(/^web:/, ""), names)}. A different
          person confirms.
          {pending.note ? <span className="text-muted-foreground"> “{pending.note}”</span> : null}
        </span>
        <Button size="sm" onClick={confirm} disabled={busy}>
          {busy ? "Confirming…" : "Confirm resolve"}
        </Button>
      </div>
      {err && <p className="mt-2 text-muted-foreground">Error: {err}</p>}
    </div>
  );
}

export function IncidentActions({
  incidentId,
  severity,
  routingPath,
  status: currentStatus,
  drill,
  pending,
  onDone,
  names,
  pinOnPhone = false,
}: {
  incidentId: string;
  severity: string;
  /** The incident's current status: the Post update list starts on it (#754). */
  status?: string;
  routingPath?: string;
  /** Set when the banner is not shown elsewhere (cards in lists): render it here. */
  names?: Record<string, string>;
  /** Pin the buttons to the bottom of the screen below sm. Detail page only. */
  pinOnPhone?: boolean;
  /** A pending resolve hides "Request resolve"; the banner owns Confirm. */
  pending: { requested_by: string; note: string | null } | null;
  /** A drill: force close skips the metrics warning, since drills are out of metrics already. */
  drill?: boolean;
  onDone: () => void;
}) {
  const [mode, setMode] = useState<null | "update" | "resolve" | "force">(null);
  const [reason, setReason] = useState("accidental");
  const [body, setBody] = useState("");
  // Only a status the person picked in the list is sent (#776). Left alone, the
  // list shows the incident's current status and the update carries none, so a
  // status change made by someone else while the dialog was open is not undone.
  const [pickedStatus, setPickedStatus] = useState<IncidentStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // A saved update that didn't reach Slack (#452): shown after the dialog closes.
  const [notice, setNotice] = useState<string | null>(null);

  async function changeSeverity(next: string) {
    setBusy(true);
    setErr(null);
    try {
      await api.setSeverity(incidentId, next);
      onDone();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  async function changeRoute(next: string) {
    setBusy(true);
    setErr(null);
    try {
      await api.setRoutingPath(incidentId, next);
      onDone();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  function close() {
    if (busy) return;
    setMode(null);
    setBody("");
    setErr(null);
  }

  async function submit() {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      let warning: string | undefined;
      if (mode === "update") warning = await api.postUpdate(incidentId, body.trim(), pickedStatus ?? undefined);
      else if (mode === "force") await api.forceClose(incidentId, reason, body.trim() || undefined);
      else warning = await api.requestResolve(incidentId, body.trim() || undefined);
      if (warning) setNotice(warning);
      close();
      onDone();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {names !== undefined && pending ? (
        <div className="mb-3">
          <PendingResolveBanner incidentId={incidentId} pending={pending} onDone={onDone} names={names} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Select
          className="h-8 w-auto"
          value={severity}
          disabled={busy}
          aria-label="Severity"
          title={severityDefinition(severity)}
          onChange={(e) => changeSeverity(e.target.value)}
        >
          {SEVERITY_TIERS.map((t) => (
            <option key={t.value} value={t.value} title={t.full}>{`${t.label} · ${t.marker}`}</option>
          ))}
        </Select>
        {routingPath ? (
          <Select
            className="h-8 w-auto"
            aria-label="Response"
            title={`${responseLabel(routingPath as RoutingPath, severity as IncidentSeverity)}: ${
              RESPONSE_MEANING[responseFor(routingPath as RoutingPath, severity as IncidentSeverity)]
            }`}
            value={routingPath}
            disabled={busy}
            onChange={(e) => changeRoute(e.target.value)}
          >
            <option value="internal">{RESPONSE_LABEL.full}</option>
            {/* Support-led is only offered at SEV3 (#366). */}
            <option value="support" disabled={needsFullResponse(severity as IncidentSeverity) && routingPath !== "support"}>
              {RESPONSE_LABEL.support_led} · {ROUTE_REASON_LABEL.support}
            </option>
            <option value="external" disabled={needsFullResponse(severity as IncidentSeverity) && routingPath !== "external"}>
              {RESPONSE_LABEL.support_led} · {ROUTE_REASON_LABEL.external}
            </option>
          </Select>
        ) : null}
        {/* Pinned to the bottom of the screen below sm (#211); inline from sm up. */}
        <div
          data-testid="incident-action-buttons"
          className={
            pinOnPhone
              ? "flex items-center gap-2 max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:z-20 max-sm:border-t max-sm:bg-background max-sm:p-3"
              : "flex items-center gap-2"
          }
        >
          <Button variant="outline" size="sm" className={pinOnPhone ? "max-sm:flex-1" : undefined} onClick={() => {
              setPickedStatus(null);
              setMode("update");
            }}>
            Post update
          </Button>
          {pending ? null : (
            <Button variant="outline" size="sm" className={pinOnPhone ? "max-sm:flex-1" : undefined} onClick={() => setMode("resolve")}>
              Request resolve
            </Button>
          )}
          {/* One person closes an accidental incident (#557). */}
          <Button variant="ghost" size="sm" className={pinOnPhone ? "max-sm:hidden" : undefined} onClick={() => setMode("force")}>
            Force close
          </Button>
        </div>
      </div>
      {err && <p className="mt-2 text-sm text-muted-foreground">Error: {err}</p>}
      {notice && (
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          {notice}
        </p>
      )}

      <Dialog
        open={mode === "update"}
        onClose={close}
        title="Post update"
      >
        <ErrorLine msg={err} />
        <div className="space-y-3">
          <Select value={pickedStatus ?? startingStatus(currentStatus)} onChange={(e) => setPickedStatus(e.target.value as IncidentStatus)}>
            {OPEN_STATUSES.map((s) => (
              <option key={s} value={s}>
                {INCIDENT_LABEL[s]}
              </option>
            ))}
          </Select>
          <Textarea
            autoFocus
            placeholder="Update details"
            maxLength={10000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" onClick={submit} disabled={busy || !body.trim()}>
              {busy ? "Posting…" : "Post update"}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog open={mode === "force"} onClose={close} title="Force close">
        <ErrorLine msg={err} />
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            Close this incident now, without a second person: for an accidental trigger, not a real incident.
            {drill ? "" : " This incident will be left out of metrics and reports."} There's no post-mortem, and it
            can't be undone: if it turns out to be real, declare a new incident. Only at the lowest severity.
          </p>
          <Select aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)}>
            {FORCE_CLOSE_REASONS.map((r) => (
              <option key={r.key} value={r.key}>
                {r.label}
              </option>
            ))}
          </Select>
          <Textarea
            placeholder={reason === "duplicate" ? "Which incident it duplicates, e.g. INC-12" : reason === "other" ? "Why (required)" : "Details (optional)"}
            maxLength={500}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" onClick={submit} disabled={busy || ((reason === "other" || reason === "duplicate") && !body.trim())}>
              {busy ? "Closing…" : "Force close"}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog open={mode === "resolve"} onClose={close} title="Request resolve">
        <ErrorLine msg={err} />
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            This requests resolution. A different person confirms to actually resolve.
          </p>
          <Textarea
            autoFocus
            placeholder="Resolution note (optional)"
            maxLength={10000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" onClick={submit} disabled={busy}>
              {busy ? "Requesting…" : "Request resolve"}
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
