/// <reference types="@cloudflare/workers-types" />
// Health check and Sign in with Slack (OIDC). Public.

import { open, type Route } from "../router";
import { json } from "../respond";
import { handleCallback, handleLogin, handleLogout } from "../../auth/oidc";

export const authRoutes: Route[] = [
  open("GET", "/health", async (_c) => {
    return json({ status: "ok" });
  }),

  // --- Dashboard auth routes (OIDC). Not HMAC-gated. ---
  open("GET", "/auth/login", async ({ env, url }) => {
    return handleLogin(url, env);
  }),

  open("GET", "/auth/callback", async ({ request, env, url }) => {
    return handleCallback(request, url, env);
  }),

  open("GET", "/auth/logout", async ({ url }) => {
    return handleLogout(url);
  }),
];
