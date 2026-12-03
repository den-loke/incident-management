import React from "react";
import ReactDOM from "react-dom/client";
import App from "@/App";
import { normalizeLegacyLocation } from "@/lib/router";
import "@/index.css";

normalizeLegacyLocation();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
