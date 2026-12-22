import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router";
import App from "@/App";
import { applyLegacyRedirect } from "@/lib/router";
import { applyAppMode, applyRegions, applySeverityDefinitions, applySeverityScheme } from "@/types";
import "@/index.css";

// Old #/path and ?incident=INC-n links (Slack, reports) → real paths.
applyLegacyRedirect();

// Severity labels in the workspace's scheme (#381), before the first render so
// every page shows the same scale. On failure the SEV1–3 defaults stay.
// The team's severity definitions (#383) need a session; signed out they stay
// unset and pickers show labels only.
const getJson = (path: string) =>
  fetch(path, { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
// The team's regions (#465) also need a session; signed out the defaults stay.
// Drills-only mode (#547) is public, so it applies signed out too.
Promise.all([getJson("/api/severity-scheme"), getJson("/api/severity-definitions"), getJson("/api/lists/regions"), getJson("/api/app-mode")])
  .then(([scheme, definitions, regions, mode]) => {
    applyAppMode(mode);
    applySeverityScheme(scheme);
    applySeverityDefinitions(definitions);
    applyRegions(regions);
  })
  .catch(() => {})
  .finally(() => {
    ReactDOM.createRoot(document.getElementById("root")!).render(
      <React.StrictMode>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </React.StrictMode>,
    );
  });
