// Tiny dependency-free history router. The Worker serves index.html for deep links.
import { useEffect, useState } from "react";
import { canonicalAppPath, localAppPath } from "../../../src/ui/appPaths";

const ROUTE_CHANGE = "app:route-change";

/** Replace old URLs in-place, including before the login screen is rendered. */
export function normalizeLegacyLocation(): void {
  const url = new URL(window.location.href);
  const canonical = canonicalAppPath(url);
  if (canonical !== url.pathname + url.search + url.hash) {
    window.history.replaceState(window.history.state, "", canonical);
  }
}

function currentPath(): string {
  normalizeLegacyLocation();
  return window.location.pathname;
}

/** Navigate without reloading; native modified-click/new-tab behavior stays intact. */
export function navigate(path: string): void {
  const next = localAppPath(path.startsWith("/") ? path : `/${path}`, window.location.origin);
  if (!next) return;
  if (window.location.pathname + window.location.search + window.location.hash !== next) {
    window.history.pushState(null, "", next);
    window.dispatchEvent(new Event(ROUTE_CHANGE));
  }
}

/** Subscribe to programmatic navigation, Back/Forward, and old hash links. */
export function useRoute(): string {
  const [path, setPath] = useState(currentPath);
  useEffect(() => {
    const onRoute = () => setPath(currentPath());
    window.addEventListener("popstate", onRoute);
    window.addEventListener("hashchange", onRoute);
    window.addEventListener(ROUTE_CHANGE, onRoute);
    onRoute();
    return () => {
      window.removeEventListener("popstate", onRoute);
      window.removeEventListener("hashchange", onRoute);
      window.removeEventListener(ROUTE_CHANGE, onRoute);
    };
  }, []);
  return path;
}

/** Match a route pattern with :param segments. */
export function matchRoute(path: string, pattern: string): Record<string, string> | null {
  const pSeg = pattern.split("/").filter(Boolean);
  const aSeg = path.split("/").filter(Boolean);
  if (pSeg.length !== aSeg.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pSeg.length; i++) {
    if (pSeg[i].startsWith(":")) {
      try {
        params[pSeg[i].slice(1)] = decodeURIComponent(aSeg[i]);
      } catch {
        return null;
      }
    } else if (pSeg[i] !== aSeg[i]) return null;
  }
  return params;
}

/** A real path anchor: copy/open-in-new-tab works even without client routing. */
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
  const href = to.startsWith("/") ? to : `/${to}`;
  return (
    <a
      href={href}
      className={className}
      onClick={(event) => {
        onClick?.();
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (!localAppPath(href, window.location.origin)) return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}
