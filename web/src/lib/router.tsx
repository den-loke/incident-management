// Path routing on React Router (history mode): real URLs like /on-call and
// /incidents/INC-12. The Worker serves index.html for unknown paths
// (assets.not_found_handling = "single-page-application"), so deep links and
// refreshes work. This module keeps the app's small routing API (Link, useRoute,
// navigate) so components don't import react-router directly.

import { useEffect } from "react";
import { Link as RRLink, useLocation, useNavigate } from "react-router-dom";

/**
 * Rewrite legacy URLs in place before the router mounts, so links already
 * posted in Slack and reports keep working:
 *   /#/insights          → /insights
 *   /?incident=INC-12    → /incidents/INC-12
 * Returns the new path when it rewrote, else null. Pure over `loc` for tests.
 */
export function legacyRedirect(loc: { pathname: string; search: string; hash: string }): string | null {
  if (loc.hash.startsWith("#/")) return loc.hash.slice(1) || "/";
  const incident = new URLSearchParams(loc.search).get("incident");
  if (incident && (loc.pathname === "/" || loc.pathname === "")) {
    return `/incidents/${encodeURIComponent(incident)}`;
  }
  return null;
}

/** Apply `legacyRedirect` to the live location (history.replaceState, no reload). */
export function applyLegacyRedirect(): void {
  const next = legacyRedirect(window.location);
  if (next) window.history.replaceState(null, "", next);
}

// Imperative navigation for code outside React components (e.g. command
// builders). Bound to React Router's navigate by <NavigationBridge/>; falls
// back to a full page load if called before the router mounts.
let navImpl: ((path: string) => void) | null = null;

export function NavigationBridge() {
  const nav = useNavigate();
  useEffect(() => {
    navImpl = (p) => nav(p);
    return () => {
      navImpl = null;
    };
  }, [nav]);
  return null;
}

/** Navigate to an in-app path. */
export function navigate(path: string): void {
  const next = path.startsWith("/") ? path : `/${path}`;
  if (navImpl) navImpl(next);
  else window.location.assign(next);
}

/** The current route path, e.g. "/on-call". */
export function useRoute(): string {
  return useLocation().pathname;
}

/**
 * Match a route path against a pattern with `:param` segments.
 * Returns the extracted params, or null if no match.
 * e.g. matchRoute("/incidents/abc", "/incidents/:id") → { id: "abc" }
 */
export function matchRoute(path: string, pattern: string): Record<string, string> | null {
  const pSeg = pattern.split("/").filter(Boolean);
  const aSeg = path.split("/").filter(Boolean);
  if (pSeg.length !== aSeg.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pSeg.length; i++) {
    if (pSeg[i].startsWith(":")) params[pSeg[i].slice(1)] = decodeURIComponent(aSeg[i]);
    else if (pSeg[i] !== aSeg[i]) return null;
  }
  return params;
}

/** An in-app link (client-side navigation, real href for open-in-new-tab). */
export function Link({
  to,
  className,
  children,
  onClick,
}: {
  to: string;
  className?: string;
  children: React.ReactNode;
  onClick?: () => void;
}) {
  return (
    <RRLink to={to.startsWith("/") ? to : `/${to}`} className={className} onClick={onClick}>
      {children}
    </RRLink>
  );
}
