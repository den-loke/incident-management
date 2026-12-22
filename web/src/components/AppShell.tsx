import {
  Activity,
  BarChart3,
  BellRing,
  Bot,
  Compass,
  Gauge,
  Globe2,
  ListChecks,
  ScrollText,
  Siren,
  Users,
  Search,
  Lightbulb,
  Wrench,
  Menu,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { buttonVariants } from "@/components/ui/button";
import { DeclareIncidentButton } from "@/components/IncidentActions";
import { Link, useRoute } from "@/lib/router";
import { cn } from "@/lib/utils";
import { APP_MODE, type Viewer } from "@/types";

export interface NavItem {
  path: string;
  label: string;
  group: "Respond" | "Learn" | "Set up" | "Feedback";
  icon: LucideIcon;
}

// Simpler than incident.io: the process is hard-coded; the few optional
// settings (severity definitions #383, regions and components #465) all work untouched.
export const NAV: NavItem[] = [
  { path: "/", label: "Status", group: "Respond", icon: Activity },
  { path: "/incidents", label: "Incidents", group: "Respond", icon: Siren },
  { path: "/on-call", label: "On-call", group: "Respond", icon: BellRing },
  { path: "/maintenance", label: "Maintenance", group: "Respond", icon: Wrench },
  { path: "/follow-ups", label: "Follow-ups", group: "Learn", icon: ListChecks },
  { path: "/insights", label: "Insights", group: "Learn", icon: BarChart3 },
  { path: "/decision-guide", label: "Decision guide", group: "Learn", icon: Compass },
  { path: "/teams", label: "Teams", group: "Set up", icon: Users },
  { path: "/severity-definitions", label: "Severity definitions", group: "Set up", icon: Gauge },
  { path: "/regions-components", label: "Regions and components", group: "Set up", icon: Globe2 },
  { path: "/audit", label: "Audit log", group: "Set up", icon: ScrollText },
  { path: "/mcp-agents", label: "MCP agents", group: "Set up", icon: Bot },
  { path: "/requests", label: "Feature requests", group: "Feedback", icon: Lightbulb },
];

const GROUPS: NavItem["group"][] = ["Respond", "Learn", "Set up", "Feedback"];

/** True when `nav` should be highlighted for the current `path`. */
function isActive(path: string, nav: string): boolean {
  if (nav === "/") return path === "/";
  return path === nav || path.startsWith(`${nav}/`);
}

export function AppShell({
  viewer,
  onDeclare,
  onOpenPalette,
  children,
}: {
  viewer: Viewer;
  onDeclare: () => void;
  onOpenPalette?: () => void;
  children: React.ReactNode;
}) {
  const path = useRoute();
  const who = viewer.name || viewer.user_id;
  return (
    <div className="mx-auto flex min-h-screen max-w-7xl gap-10 px-4 sm:px-8">
      {/* Left nav: its own column on the app surface; no side borders. */}
      <aside className="sticky top-0 hidden h-screen w-56 shrink-0 flex-col py-6 sm:flex">
        <Link to="/" className="mb-8 flex items-center gap-2.5 px-2">
          <span className="grid h-7 w-7 place-items-center rounded-md bg-primary text-sm font-bold text-primary-foreground">
            !
          </span>
          <span className="text-sm font-semibold tracking-tight">Incidents</span>
        </Link>
        <NavList path={path} />
        <div className="mt-auto flex items-center justify-between gap-2 px-2.5 pt-6 text-sm">
          <span className="flex min-w-0 items-center gap-2">
            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-muted text-[11px] font-semibold">
              {who.slice(0, 1).toUpperCase()}
            </span>
            <span className="truncate text-muted-foreground">{who}</span>
          </span>
          <a className="shrink-0 text-xs text-muted-foreground hover:text-foreground" href="/auth/logout">
            Sign out
          </a>
        </div>
      </aside>

      {/* Content region */}
      <div className="min-w-0 flex-1 py-6">
        <header className="sticky top-0 z-10 -mx-4 mb-8 flex items-center gap-3 bg-surface/85 px-4 py-2 backdrop-blur-sm sm:mx-0 sm:px-0">
          {/* Phone: menu button + current page title; the sheet holds the grouped nav (#214) */}
          <MobileNav path={path} who={who} />
          <div className="ml-auto flex shrink-0 items-center gap-1 text-sm text-muted-foreground sm:gap-2">
            {onOpenPalette && (
              <button
                type="button"
                onClick={onOpenPalette}
                className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "w-8 px-0 sm:hidden")}
                aria-label="Open command palette"
              >
                <Search className="h-4 w-4" aria-hidden />
              </button>
            )}
            {onOpenPalette && (
              <button
                type="button"
                onClick={onOpenPalette}
                className="hidden h-9 w-56 items-center justify-between gap-2 rounded-md bg-card px-3 text-sm text-muted-foreground shadow-xs ring-1 ring-border transition-colors hover:text-foreground sm:flex"
                aria-label="Open command palette"
              >
                <span className="flex items-center gap-2">
                  <Search className="h-3.5 w-3.5" aria-hidden />
                  Search or jump to…
                </span>
                <kbd className="rounded bg-muted px-1.5 py-0.5 font-sans text-[10px]">⌘K</kbd>
              </button>
            )}
            <DeclareIncidentButton onDone={onDeclare} />
          </div>
        </header>
        {APP_MODE.drillsOnly && (
          // Drills-only mode (#547): say so on every page.
          <p role="status" className="-mt-6 mb-6 rounded-lg bg-muted/60 px-3 py-2 text-sm">
            <span className="font-medium">Drill mode:</span> nothing here is real. This workspace runs drills only.
          </p>
        )}
        <main className="pb-20">{children}</main>
      </div>
    </div>
  );
}

function NavList({ path, onNavigate }: { path: string; onNavigate?: () => void }) {
  return (
    <nav className="flex flex-col gap-6">
      {GROUPS.map((g) => (
        <div key={g}>
          <p className="mb-1.5 px-2.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground/80">{g}</p>
          <div className="flex flex-col gap-0.5">
            {NAV.filter((n) => n.group === g).map((item) => {
              const active = isActive(path, item.path);
              const Icon = item.icon;
              return (
                <Link
                  key={item.path}
                  to={item.path}
                  onClick={onNavigate}
                  className={cn(
                    "flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm transition-colors max-sm:py-2.5",
                    active
                      ? "bg-card font-medium text-foreground shadow-xs ring-1 ring-border"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden />
                  {item.label}
                </Link>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}

function MobileNav({ path, who }: { path: string; who: string }) {
  const [open, setOpen] = useState(false);
  const current = NAV.find((n) => isActive(path, n.path));
  // Close on route change and on Esc.
  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <div className="flex min-w-0 items-center gap-1 sm:hidden">
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "w-9 shrink-0 px-0")}
        aria-label="Open menu"
        aria-expanded={open}
      >
        <Menu className="h-5 w-5" aria-hidden />
      </button>
      <span className="truncate text-sm font-semibold">{current?.label ?? "Incidents"}</span>
      {open &&
        createPortal(
          <div data-backdrop className="fixed inset-0 z-50 bg-black/40" onClick={() => setOpen(false)}>
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Menu"
              className="flex h-full w-72 max-w-[85vw] flex-col overflow-y-auto bg-surface px-4 py-5 shadow-lg"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mb-6 flex items-center justify-between">
                <span className="flex items-center gap-2.5 px-1">
                  <span className="grid h-7 w-7 place-items-center rounded-md bg-primary text-sm font-bold text-primary-foreground">!</span>
                  <span className="text-sm font-semibold tracking-tight">Incidents</span>
                </span>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "w-9 px-0")}
                  aria-label="Close menu"
                >
                  <X className="h-5 w-5" aria-hidden />
                </button>
              </div>
              <NavList path={path} onNavigate={() => setOpen(false)} />
              <div className="mt-auto flex items-center justify-between gap-2 border-t pt-4 text-sm">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-muted text-[11px] font-semibold">
                    {who.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="truncate text-muted-foreground">{who}</span>
                </span>
                <a className="shrink-0 text-sm font-medium text-foreground underline underline-offset-4" href="/auth/logout">
                  Sign out
                </a>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
