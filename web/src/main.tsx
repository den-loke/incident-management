import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router";
import App from "@/App";
import { applyLegacyRedirect } from "@/lib/router";
import { applySeverityScheme } from "@/types";
import "@/index.css";

// Old #/path and ?incident=INC-n links (Slack, reports) → real paths.
applyLegacyRedirect();

// Severity labels in the workspace's scheme (#381), before the first render so
// every page shows the same scale. On failure the SEV1–3 defaults stay.
fetch("/api/severity-scheme")
  .then((r) => (r.ok ? r.json() : null))
  .then((view) => applySeverityScheme(view))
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
