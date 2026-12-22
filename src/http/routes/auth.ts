/// <reference types="@cloudflare/workers-types" />
// Dashboard sign-in (Sign in with Slack, OIDC). Not HMAC-gated.
import { handleCallback, handleLogin, handleLogout } from "../../auth/oidc";
import { open, type Route } from "../router";

export const authRoutes: Route[] = [
  open("GET", "/auth/login", ({ url, env }) => handleLogin(url, env)),
  open("GET", "/auth/callback", ({ request, url, env }) => handleCallback(request, url, env)),
  open("GET", "/auth/logout", ({ url }) => handleLogout(url)),
];
