import { createContext, useContext, useEffect, useState } from "react";

/** How often the open page refetches while the tab is visible (#212). */
export const REFRESH_MS = 20_000;
/** Don't refetch again on focus/visibility if we just did. */
const MIN_GAP_MS = 5_000;

interface Live {
  /** When data was last fetched (ms since epoch), or null before the first load. */
  updatedAt: number | null;
  /** Bumps on every refresh so self-fetching pages can reload too. */
  tick: number;
}

export const LiveContext = createContext<Live>({ updatedAt: null, tick: 0 });

export function useLive(): Live {
  return useContext(LiveContext);
}

/**
 * True when a refresh should wait: a dialog is open, or someone is typing in a
 * field that has text in it. (Refreshes never remount pages, so typed text is
 * safe anyway; this just avoids moving things under someone mid-edit.)
 */
export function editInProgress(): boolean {
  if (typeof document === "undefined") return false;
  if (document.querySelector('[role="dialog"]')) return true;
  const el = document.activeElement;
  if (el instanceof HTMLTextAreaElement) return el.value.length > 0;
  if (el instanceof HTMLInputElement) {
    const textual = !["checkbox", "radio", "button", "submit", "range", "color"].includes(el.type);
    return textual && el.value.length > 0;
  }
  return false;
}

/**
 * Calls `refresh` every REFRESH_MS while the tab is visible, and when the tab
 * becomes visible or focused again. A hidden tab makes no requests.
 */
export function useAutoRefresh(refresh: () => void, enabled: boolean, lastRefreshAt: () => number): void {
  useEffect(() => {
    if (!enabled) return;
    const visible = () => document.visibilityState === "visible";
    const maybe = (minGap: number) => {
      if (!visible() || editInProgress()) return;
      if (Date.now() - lastRefreshAt() < minGap) return;
      refresh();
    };
    const timer = window.setInterval(() => maybe(REFRESH_MS - 1000), REFRESH_MS);
    const onWake = () => maybe(MIN_GAP_MS);
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [refresh, enabled, lastRefreshAt]);
}

export function agoLabel(seconds: number): string {
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const m = Math.floor(seconds / 60);
  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

/** "Updated 12s ago", ticking locally (no requests). */
export function UpdatedAgo({ className }: { className?: string }) {
  const { updatedAt } = useLive();
  const [, setNow] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setNow((n) => n + 1), 5_000);
    return () => window.clearInterval(t);
  }, []);
  if (updatedAt == null) return null;
  const secs = Math.max(0, Math.round((Date.now() - updatedAt) / 1000));
  return (
    <span className={className ?? "text-xs text-muted-foreground"} title="This page refreshes itself every 20 seconds">
      Updated {agoLabel(secs)}
    </span>
  );
}
