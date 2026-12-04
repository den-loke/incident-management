import { Siren } from "lucide-react";
import { Field } from "@/components/ui/page";
import { RegionPicker } from "@/components/Regions";
import type { RegionId } from "@/types";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input, Select, Textarea } from "@/components/ui/form";
import * as api from "@/lib/api";
import { uname } from "@/lib/utils";
import { INCIDENT_LABEL, type IncidentStatus } from "@/types";

const OPEN_STATUSES: IncidentStatus[] = ["investigating", "identified", "monitoring"];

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
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  function reset() {
    setName("");
    setBody("");
    setSeverity("sev2");
    setRoutingPath("internal");
    setRegions([]);
    setErr(null);
  }

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      await api.declareIncident(name.trim(), body.trim() || undefined, severity, routingPath, regions);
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
    <Dialog open={open} onClose={() => !busy && onClose()} title="Declare incident">
      <ErrorLine msg={err} />
      <div className="space-y-3">
        <Input
          autoFocus
          placeholder="Incident name (e.g. Checkout returning 500s)"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Select value={severity} onChange={(e) => setSeverity(e.target.value)}>
          <option value="sev1">SEV1 · Major</option>
          <option value="sev2">SEV2 · Partial</option>
          <option value="sev3">SEV3 · Minor</option>
        </Select>
        <Select value={routingPath} onChange={(e) => setRoutingPath(e.target.value)}>
          <option value="internal">Internal (our systems)</option>
          <option value="external">External (upstream / partner)</option>
          <option value="support">Support only (minor, no Engineering)</option>
        </Select>
        <Field label="Affected regions" hint="Leave on “All regions” if you’re not sure. You can change it later.">
          <RegionPicker value={regions} onChange={setRegions} disabled={busy} />
        </Field>
        <Textarea
          placeholder="First update (optional)"
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={submit} disabled={busy || !name.trim()}>
            {busy ? "Declaring…" : "Declare"}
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
      <Button onClick={() => setOpen(true)} aria-label="Declare incident">
        <Siren className="h-4 w-4" aria-hidden />
        <span className="sm:hidden">Declare</span>
        <span className="hidden sm:inline">Declare incident</span>
      </Button>
      <DeclareIncidentDialog open={open} onClose={() => setOpen(false)} onDone={onDone} />
    </>
  );
}

export function IncidentActions({
  incidentId,
  severity,
  routingPath,
  pending,
  onDone,
  names,
  layout = "inline",
}: {
  incidentId: string;
  severity: string;
  routingPath?: string;
  pending: { requested_by: string; note: string | null } | null;
  onDone: () => void;
  names?: Record<string, string>;
  /**
   * "inline" (default): selects, Post update and the pending-resolve text in one row.
   * "header": for the incident page header (#211). Post update / Request resolve
   * pin to the bottom of the screen below `sm`, and the pending-resolve prompt is
   * left to <PendingResolveBanner/>.
   */
  layout?: "inline" | "header";
}) {
  const header = layout === "header";
  const [mode, setMode] = useState<null | "update" | "resolve">(null);
  const [body, setBody] = useState("");
  const [status, setStatus] = useState<IncidentStatus>("monitoring");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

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
    try {
      if (mode === "update") await api.postUpdate(incidentId, body.trim(), status);
      else await api.requestResolve(incidentId, body.trim() || undefined);
      close();
      onDone();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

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
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          className="h-8 w-auto"
          value={severity}
          disabled={busy}
          onChange={(e) => changeSeverity(e.target.value)}
        >
          <option value="sev1">SEV1 · Major</option>
          <option value="sev2">SEV2 · Partial</option>
          <option value="sev3">SEV3 · Minor</option>
        </Select>
        {routingPath ? (
          <Select
            className="h-8 w-auto"
            aria-label="Route"
            value={routingPath}
            disabled={busy}
            onChange={(e) => changeRoute(e.target.value)}
          >
            <option value="internal">Internal (full response)</option>
            <option value="support">Support only (no Engineering)</option>
            <option value="external">External (partner)</option>
          </Select>
        ) : null}
        <div
          className={
            header
              ? "fixed inset-x-0 bottom-0 z-30 flex gap-2 border-t bg-background p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:static sm:z-auto sm:border-0 sm:bg-transparent sm:p-0"
              : "contents"
          }
          data-testid={header ? "incident-action-bar" : undefined}
        >
          <Button
            variant="outline"
            size="sm"
            className={header ? "flex-1 sm:flex-none" : undefined}
            onClick={() => setMode("update")}
          >
            Post update
          </Button>
          {pending ? (
            header ? null : (
              <>
                <span className="text-xs text-muted-foreground">
                  Resolve requested by {uname(pending.requested_by.replace(/^web:/, ""), names)} — a different person confirms.
                </span>
                <Button size="sm" onClick={confirm} disabled={busy}>
                  {busy ? "Confirming…" : "Confirm resolve"}
                </Button>
              </>
            )
          ) : (
            <Button
              variant="outline"
              size="sm"
              className={header ? "flex-1 sm:flex-none" : undefined}
              onClick={() => setMode("resolve")}
            >
              Request resolve
            </Button>
          )}
        </div>
      </div>
      {err && <p className="mt-2 text-sm text-muted-foreground">Error: {err}</p>}

      <Dialog
        open={mode === "update"}
        onClose={close}
        title="Post update"
      >
        <ErrorLine msg={err} />
        <div className="space-y-3">
          <Select value={status} onChange={(e) => setStatus(e.target.value as IncidentStatus)}>
            {OPEN_STATUSES.map((s) => (
              <option key={s} value={s}>
                {INCIDENT_LABEL[s]}
              </option>
            ))}
          </Select>
          <Textarea
            autoFocus
            placeholder="Update details"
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

      <Dialog open={mode === "resolve"} onClose={close} title="Request resolve">
        <ErrorLine msg={err} />
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            This requests resolution. A different person confirms to actually resolve.
          </p>
          <Textarea
            autoFocus
            placeholder="Resolution note (optional)"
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

/**
 * A pending resolve is the first thing on the incident page (#211): who asked,
 * and a Confirm button for a different person. The two-person rule is enforced
 * server-side; this only surfaces it.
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
    <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted px-4 py-3 text-sm">
      <span>
        <span className="font-medium">
          Resolve requested by {uname(pending.requested_by.replace(/^web:/, ""), names)}.
        </span>{" "}
        <span className="text-muted-foreground">A different person confirms.</span>
        {pending.note ? <span className="block text-muted-foreground">Note: {pending.note}</span> : null}
        {err ? <span className="block text-muted-foreground">Error: {err}</span> : null}
      </span>
      <Button size="sm" onClick={confirm} disabled={busy}>
        {busy ? "Confirming…" : "Confirm resolve"}
      </Button>
    </div>
  );
}
