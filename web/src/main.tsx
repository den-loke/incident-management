import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "@/App";
import { applyLegacyRedirect } from "@/lib/router";
import "@/index.css";

// Old #/path and ?incident=INC-n links (Slack, reports) → real paths.
applyLegacyRedirect();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);
