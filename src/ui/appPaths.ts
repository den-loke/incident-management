// Shared URL rules for the browser router and the OIDC return destination.
// Keep endpoint paths (/api, /auth, /slack, /mcp, /health) out of redirects.
const PAGES = new Set([
  "/", "/status", "/incidents", "/on-call", "/maintenance", "/follow-ups",
  "/insights", "/teams", "/audit", "/mcp-agents", "/decision-guide",
]);

/** Accept only root-relative, local app pages, never protocol-relative URLs. */
export function localAppPath(value: string | null, origin: string): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin) return null;
    const detail = url.pathname.match(/^\/incidents\/([^/]+)$/);
    const id = detail ? decodeURIComponent(detail[1]) : null;
    if (!PAGES.has(url.pathname) && (!id || /[/\\\u0000-\u001f\u007f]/.test(id))) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

/** Translate old Slack/browser links without dropping unrelated query params. */
export function canonicalAppPath(url: URL): string {
  const next = new URL(url);
  const hashPath = next.hash.startsWith("#/") ? next.hash.slice(1) : null;
  const incident = next.searchParams.get("incident");
  if (hashPath && localAppPath(hashPath, next.origin)) {
    const route = new URL(hashPath, next.origin);
    next.pathname = route.pathname;
    // A query on the explicit hash route wins over the outer query.
    for (const key of new Set(route.searchParams.keys())) next.searchParams.delete(key);
    for (const [key, value] of route.searchParams) next.searchParams.append(key, value);
    next.searchParams.delete("incident");
    next.hash = route.hash;
  } else if (incident) {
    next.pathname = `/incidents/${encodeURIComponent(incident)}`;
    next.searchParams.delete("incident");
  }
  return next.pathname + next.search + next.hash;
}

export function loginPath(url: URL): string {
  const destination = localAppPath(canonicalAppPath(url), url.origin) ?? "/";
  return `/auth/login?returnTo=${encodeURIComponent(destination)}`;
}
