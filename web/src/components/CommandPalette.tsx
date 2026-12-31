// ⌘K / Ctrl+K command palette. A single fixed command set (single-tenant
// stance — no configurable palette) over plumbing we already have:
//   • Navigation — every left-nav page + dynamic "Go to INC-N" for open incidents.
//   • Quick actions — Declare (opens the shared declare modal directly); Post
//     update / Change severity / Resolve jump to the incident's detail page where
//     the shared IncidentActions live (those actions need a specific incident).
//   • Ask (tier 3) — any typed question can be asked of the incident data; the
//     server answers via the read-only MCP tools and cites what it used.
// Dependency-free: no cmdk library, matching the project's zero-dep hash router.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { navigate, useRoute } from "@/lib/router";
import { NAV } from "@/components/AppShell";
import { SEVERITY_LABEL, INCIDENT_LABEL, type StatusResponse } from "@/types";
import { askQuestion, type AskResponse } from "@/lib/api";
import { orderPaletteRows } from "@/lib/paletteOrder";

type CommandGroup = "Ask" | "Navigation" | "Incidents" | "Actions";

interface Command {
  id: string;
  group: CommandGroup;
  title: string;
  /** Extra words folded into the match haystack (aliases, incident names). */
  keywords?: string;
  hint?: string;
  /** Set on per-incident actions: shown only on that incident's page or when its id is typed (#218). */
  actionFor?: string;
  /** Set on "Go to INC-n" rows of resolved incidents: shown only once something is typed. */
  searchOnly?: boolean;
  run: () => void;
}

const OPEN_STATUSES = new Set(["investigating", "identified", "monitoring"]);

/** Short incident handle. Production ids are already "INC-42"; fall back to
 *  synthesizing "INC-<n>" from a trailing number, else the raw id. */
function incidentHandle(id: string): string {
  if (/^inc-\d+$/i.test(id)) return id.toUpperCase();
  const m = id.match(/(\d+)\s*$/);
  return m ? `INC-${m[1]}` : id;
}

function buildCommands(
  data: StatusResponse,
  onDeclare: () => void,
  close: () => void,
): Command[] {
  const cmds: Command[] = [];

  // 1) Navigation — straight from the nav registry.
  for (const item of NAV) {
    cmds.push({
      id: `nav:${item.path}`,
      group: "Navigation",
      title: `Go to ${item.label}`,
      keywords: item.path,
      run: () => {
        navigate(item.path);
        close();
      },
    });
  }

  // 2) Declare — opens the shared declare modal directly.
  cmds.push({
    id: "action:declare",
    group: "Actions",
    title: "Declare incident",
    keywords: "new create open raise",
    hint: "opens declare form",
    run: () => {
      close();
      onDeclare();
    },
  });

  // 3) Per-incident entries. Open incidents get action shortcuts (which jump to
  //    the detail page where IncidentActions lives); all incidents get "Go to".
  const openFirst = [...data.incidents].sort((a, b) => {
    const ao = OPEN_STATUSES.has(a.status) ? 0 : 1;
    const bo = OPEN_STATUSES.has(b.status) ? 0 : 1;
    return ao - bo || b.created_at.localeCompare(a.created_at);
  });

  for (const inc of openFirst) {
    const handle = incidentHandle(inc.id);
    const isOpen = OPEN_STATUSES.has(inc.status);
    const meta = `${SEVERITY_LABEL[inc.severity]} · ${INCIDENT_LABEL[inc.status]}`;
    const detailPath = `/incidents/${encodeURIComponent(inc.id)}`;

    cmds.push({
      id: `inc:${inc.id}`,
      group: "Incidents",
      title: `${handle} — ${inc.name}`,
      keywords: `${inc.id} ${inc.name} ${meta}`,
      hint: meta,
      searchOnly: !isOpen,
      run: () => {
        navigate(detailPath);
        close();
      },
    });

    if (isOpen) {
      for (const [verb, label] of [
        ["update", "Post update"],
        ["severity", "Change severity"],
        ["resolve", "Resolve"],
      ] as const) {
        cmds.push({
          id: `inc:${inc.id}:${verb}`,
          group: "Actions",
          title: `${label} on ${handle}`,
          keywords: `${inc.name} ${verb}`,
          hint: inc.name,
          actionFor: inc.id,
          run: () => {
            navigate(detailPath);
            close();
          },
        });
      }
    }
  }

  return cmds;
}

/** Case-insensitive subsequence match (fuzzy), like most command palettes. */
function matches(query: string, hay: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const h = hay.toLowerCase();
  let i = 0;
  for (let j = 0; j < h.length && i < q.length; j++) {
    if (h[j] === q[i]) i++;
  }
  return i === q.length;
}

export function CommandPalette({
  open,
  onClose,
  data,
  onDeclare,
}: {
  open: boolean;
  onClose: () => void;
  data: StatusResponse;
  onDeclare: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [ask, setAsk] = useState<{ question: string; result?: AskResponse } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const path = useRoute();
  const commands = useMemo(
    () => buildCommands(data, onDeclare, onClose),
    [data, onDeclare, onClose],
  );

  const runAsk = useCallback((question: string) => {
    setAsk({ question });
    askQuestion(question)
      .then((result) => setAsk((cur) => (cur?.question === question ? { question, result } : cur)))
      .catch((e: Error) =>
        setAsk((cur) => (cur?.question === question ? { question, result: { ok: false, error: "failed", message: e.message } } : cur)),
      );
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim();
    const here = decodeURIComponent(path.match(/^\/incidents\/([^/]+)/)?.[1] ?? "").toLowerCase();
    const typed = q.toLowerCase();
    const hits = commands.filter((c) => {
      if (!matches(q, `${c.title} ${c.keywords ?? ""}`)) return false;
      // Default view: Declare, active incidents, pages. Per-incident actions
      // appear on that incident's page or when its id is typed.
      if (c.actionFor && !(c.actionFor.toLowerCase() === here || typed.includes(incidentHandle(c.actionFor).toLowerCase()) || typed.includes(c.actionFor.toLowerCase()))) return false;
      if (c.searchOnly && !q) return false;
      return true;
    });
    // Tier 3: anything that reads like a question can be asked of the data.
    if (q.length >= 3) {
      const askCmd: Command = { id: "ask", group: "Ask", title: `Ask: ${q}`, hint: "answers from incident data", run: () => runAsk(q) };
      // A question (or no other match) puts Ask first; otherwise it trails.
      return orderPaletteRows(q.includes(" ") || q.endsWith("?") || hits.length === 0 ? [askCmd, ...hits] : [...hits, askCmd], q);
    }
    return orderPaletteRows(hits, q);
  }, [commands, query, runAsk, path]);

  // Reset transient state each time the palette opens.
  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      setAsk(null);
      // focus after paint
      const t = setTimeout(() => inputRef.current?.focus(), 0);
      return () => clearTimeout(t);
    }
  }, [open]);

  // Clamp the active index whenever the result set shrinks.
  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  // Keep the active row scrolled into view.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((a) => (filtered.length ? (a + 1) % filtered.length : 0));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => (filtered.length ? (a - 1 + filtered.length) % filtered.length : 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        // Showing an answer: Enter doesn't re-ask (each question is a model call).
        if (!ask) filtered[active]?.run();
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (ask) setAsk(null);
        else onClose();
      }
    },
    [filtered, active, onClose, ask],
  );

  if (!open) return null;

  // Render in grouped order while keeping a single flat index for navigation.
  // `filtered` is already in drawn order (#758), so the flat index below matches it.
  const order: CommandGroup[] = [...new Set(filtered.map((c) => c.group))];
  let flat = -1;

  return (
    <div
      data-backdrop
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 px-4 pt-[12vh]"
      onMouseDown={onClose}
      role="presentation"
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-xl bg-surface shadow-2xl ring-1 ring-black/10"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Command palette"
      >
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            setAsk(null);
          }}
          onKeyDown={onKeyDown}
          placeholder="Search pages, incidents, actions…"
          className="w-full bg-transparent px-4 py-3.5 text-sm outline-hidden placeholder:text-muted-foreground"
          aria-label="Command palette search"
        />
        <div className="h-px bg-border" />
        {ask ? (
          <AskPanel
            question={ask.question}
            result={ask.result}
            onOpenIncident={(id) => {
              navigate(`/incidents/${encodeURIComponent(id)}`);
              onClose();
            }}
          />
        ) : (
        <div ref={listRef} className="max-h-[52vh] overflow-y-auto py-1.5">
          {filtered.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">No results</p>
          )}
          {order.map((group) => {
            const rows = filtered.filter((c) => c.group === group);
            if (rows.length === 0) return null;
            return (
              <div key={group} className="mb-1">
                <p className="px-4 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {group}
                </p>
                {rows.map((c) => {
                  flat++;
                  const idx = flat;
                  const isActive = idx === active;
                  return (
                    <button
                      key={c.id}
                      data-idx={idx}
                      type="button"
                      onMouseEnter={() => setActive(idx)}
                      onClick={() => c.run()}
                      className={[
                        "flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-sm",
                        isActive ? "bg-accent text-accent-foreground" : "text-foreground",
                      ].join(" ")}
                    >
                      <span className="truncate">{c.title}</span>
                      {c.hint && (
                        <span className="shrink-0 text-xs text-muted-foreground">{c.hint}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
        )}
        <div className="flex items-center gap-3 border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
          <span><kbd className="font-sans">↑↓</kbd> navigate</span>
          <span><kbd className="font-sans">↵</kbd> select</span>
          <span><kbd className="font-sans">esc</kbd> {ask ? "back" : "close"}</span>
        </div>
      </div>
    </div>
  );
}

const TOOL_LABEL: Record<string, string> = {
  get_report: "Report",
  get_insights: "Insights",
  list_follow_ups: "Follow-ups",
  list_incidents: "Incident history",
  get_incident: "Incident",
  get_incident_timeline: "Timeline",
  get_draft_report_data: "Post-mortem data",
};

/** The Ask answer, with the data it was grounded in. */
function AskPanel({
  question,
  result,
  onOpenIncident,
}: {
  question: string;
  result?: AskResponse;
  onOpenIncident: (id: string) => void;
}) {
  const incidents = result?.ok ? [...new Set(result.citations.flatMap((c) => c.incident_ids))].slice(0, 12) : [];
  const sources = result?.ok ? [...new Set(result.citations.map((c) => TOOL_LABEL[c.tool] ?? c.tool))] : [];
  return (
    <div className="max-h-[52vh] space-y-3 overflow-y-auto px-4 py-3 text-sm" aria-live="polite">
      <p className="text-muted-foreground">{question}</p>
      {!result && <p className="text-muted-foreground">Looking through the incident data…</p>}
      {result && !result.ok && <p>{result.message}</p>}
      {result?.ok && (
        <>
          <p className="whitespace-pre-wrap">{result.answer}</p>
          {incidents.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {incidents.map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onOpenIncident(id)}
                  className="rounded-md bg-muted px-2 py-0.5 text-xs hover:bg-accent"
                >
                  {id}
                </button>
              ))}
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">
            {sources.length ? `Sources: ${sources.join(", ")}.` : "No incident data was used."}
          </p>
        </>
      )}
    </div>
  );
}

/** Global ⌘K / Ctrl+K listener. Returns [open, setOpen]. */
export function useCommandPalette(): [boolean, (v: boolean) => void] {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return [open, setOpen];
}
