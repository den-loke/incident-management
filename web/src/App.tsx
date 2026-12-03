import { useCallback, useEffect, useState } from "react";
import { fetchIncident, fetchStatus, UnauthorizedError } from "@/lib/api";
import { LoginScreen } from "@/components/LoginScreen";
import { AppShell } from "@/components/AppShell";
import { CommandPalette, useCommandPalette } from "@/components/CommandPalette";
import { DeclareIncidentDialog } from "@/components/IncidentActions";
import { Navigate, Route, Routes, useParams } from "react-router-dom";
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
  const [extra, setExtra] = useState<{ id: string; data: StatusResponse } | "missing" | null>(null);
  useEffect(() => {
    if (inList) return;
    let cancelled = false;
    setExtra(null);
    fetchIncident(id)
      .then((r) => {
        if (cancelled) return;
        setExtra(
          r
            ? {
                id,
                data: {
                  ...data,
                  incidents: [...data.incidents, r.incident],
                  user_names: { ...data.user_names, ...r.user_names },
                },
              }
            : "missing",
        );
      })
      .catch(() => !cancelled && setExtra("missing"));
    return () => {
      cancelled = true;
    };
  }, [id, inList, data]);
  if (inList) return <IncidentDetailPage id={id} data={data} onChange={onChange} />;
  if (extra === null || (extra !== "missing" && extra.id !== id)) {
    return <p className="text-sm text-muted-foreground">Loading incident…</p>;
  }
  return (
    <IncidentDetailPage id={id} data={extra === "missing" ? data : extra.data} onChange={onChange} />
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

  const load = useCallback(() => {
    let cancelled = false;
    fetchStatus()
      .then((data) => !cancelled && setState({ kind: "ready", data }))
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
    <>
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
    </>
  );
}
