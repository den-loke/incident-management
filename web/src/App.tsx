import { useCallback, useEffect, useRef, useState } from "react";
import { LiveContext, useAutoRefresh } from "@/lib/live";
import { fetchIncident, fetchStatus, UnauthorizedError } from "@/lib/api";
import { LoginScreen } from "@/components/LoginScreen";
import { AppShell } from "@/components/AppShell";
import { CommandPalette, useCommandPalette } from "@/components/CommandPalette";
import { DeclareIncidentDialog } from "@/components/IncidentActions";
import { Navigate, Route, Routes, useParams } from "react-router";
import { NavigationBridge } from "@/lib/router";
import { StatusPageView } from "@/pages/StatusPageView";
import { IncidentsListPage } from "@/pages/IncidentsListPage";
import { IncidentDetailPage } from "@/pages/IncidentDetailPage";
import {
  OnCallPage,
  FollowUpsPage,
  InsightsPage,
  TeamsPage,
  MaintenancePage,
  AuditPage,
  DecisionGuidePage,
  McpAgentsPage,
  SeverityDefinitionsPage,
  RegionsComponentsPage,
  FeatureRequestsPage,
} from "@/pages/sectionPages";
import type { StatusResponse } from "@/types";

type State =
  | { kind: "loading" }
  | { kind: "login" }
  | { kind: "error"; message: string }
  | { kind: "ready"; data: StatusResponse };

function IncidentRoute({ data, onChange }: { data: StatusResponse; onChange: () => void }) {
  const { id = "" } = useParams();
  const inList = data.incidents.some((i) => i.id === id);
  // Incidents older than the status payload's recent window are fetched by id,
  // so links to them still open (#154). Refetched whenever the payload changes.
  // The previous result stays on screen while a background refresh runs, so the
  // page never remounts and typed text survives (#212).
  const [extra, setExtra] = useState<{ id: string; data: StatusResponse | "missing" } | null>(null);
  useEffect(() => {
    if (inList) return;
    let cancelled = false;
    fetchIncident(id)
      .then((r) => {
        if (cancelled) return;
        setExtra({
          id,
          data: r
            ? {
                ...data,
                incidents: [...data.incidents, r.incident],
                user_names: { ...data.user_names, ...r.user_names },
              }
            : "missing",
        });
      })
      .catch(() => !cancelled && setExtra({ id, data: "missing" }));
    return () => {
      cancelled = true;
    };
  }, [id, inList, data]);
  // Keyed by incident, so moving to another incident starts a fresh page: an editor
  // left open on one never carries its values onto the next (#755).
  if (inList) return <IncidentDetailPage key={id} id={id} data={data} onChange={onChange} />;
  if (extra === null || extra.id !== id) {
    return <p className="text-sm text-muted-foreground">Loading incident…</p>;
  }
  return (
    <IncidentDetailPage key={id} id={id} data={extra.data === "missing" ? data : extra.data} onChange={onChange} />
  );
}

function Routed({ data, onChange }: { data: StatusResponse; onChange: () => void }) {
  return (
    <Routes>
      <Route path="/" element={<StatusPageView data={data} />} />
      <Route path="/incidents" element={<IncidentsListPage data={data} />} />
      <Route path="/incidents/:id" element={<IncidentRoute data={data} onChange={onChange} />} />
      <Route path="/on-call" element={<OnCallPage />} />
      <Route path="/maintenance" element={<MaintenancePage data={data} onChange={onChange} />} />
      <Route path="/follow-ups" element={<FollowUpsPage />} />
      <Route path="/insights" element={<InsightsPage />} />
      <Route path="/teams" element={<TeamsPage />} />
      <Route path="/severity-definitions" element={<SeverityDefinitionsPage />} />
      <Route path="/regions-components" element={<RegionsComponentsPage />} />
      <Route path="/audit" element={<AuditPage data={data} />} />
      <Route path="/mcp-agents" element={<McpAgentsPage />} />
      <Route path="/decision-guide" element={<DecisionGuidePage />} />
      <Route path="/requests" element={<FeatureRequestsPage />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default function App() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [paletteOpen, setPaletteOpen] = useCommandPalette();
  const [declareOpen, setDeclareOpen] = useState(false);

  const [live, setLive] = useState<{ updatedAt: number | null; tick: number }>({ updatedAt: null, tick: 0 });
  const lastRefresh = useRef(0);
  const getLastRefresh = useCallback(() => lastRefresh.current, []);

  const load = useCallback(() => {
    let cancelled = false;
    lastRefresh.current = Date.now();
    fetchStatus()
      .then((data) => {
        if (cancelled) return;
        setState({ kind: "ready", data });
        setLive((l) => ({ updatedAt: Date.now(), tick: l.tick + 1 }));
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof UnauthorizedError) setState({ kind: "login" });
        else setState({ kind: "error", message: String(err?.message ?? err) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => load(), [load]);

  // Background refresh: a failed refetch keeps what's on screen rather than
  // replacing the page with an error (only a lost session shows the login).
  const refresh = useCallback(() => {
    lastRefresh.current = Date.now();
    fetchStatus()
      .then((data) => {
        setState((s) => (s.kind === "ready" || s.kind === "error" ? { kind: "ready", data } : s));
        setLive((l) => ({ updatedAt: Date.now(), tick: l.tick + 1 }));
      })
      .catch((err) => {
        if (err instanceof UnauthorizedError) setState({ kind: "login" });
      });
  }, []);
  useAutoRefresh(refresh, state.kind === "ready", getLastRefresh);

  if (state.kind === "loading") {
    return (
      <div className="grid min-h-screen place-items-center text-sm text-muted-foreground">Loading…</div>
    );
  }
  if (state.kind === "login") return <LoginScreen />;
  if (state.kind === "error") {
    return (
      <div className="grid min-h-screen place-items-center px-4 text-center text-sm text-muted-foreground">
        <div>
          <p className="mb-2 font-medium text-foreground">Couldn’t load status</p>
          <p>{state.message}</p>
        </div>
      </div>
    );
  }
  return (
    <LiveContext.Provider value={live}>
      <NavigationBridge />
      <AppShell
        viewer={state.data.viewer}
        onDeclare={load}
        onOpenPalette={() => setPaletteOpen(true)}
      >
        <Routed data={state.data} onChange={load} />
      </AppShell>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        data={state.data}
        onDeclare={() => setDeclareOpen(true)}
      />
      <DeclareIncidentDialog
        open={declareOpen}
        onClose={() => setDeclareOpen(false)}
        onDone={load}
      />
    </LiveContext.Provider>
  );
}
