import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Textarea } from "@/components/ui/form";
import { Separator } from "@/components/ui/separator";
import * as api from "@/lib/api";
import { ActionItemMeta } from "@/components/ActionItemMeta";
import type { Postmortem } from "@/lib/api";
import { useLive } from "@/lib/live";
import { startLoad } from "@/lib/load";
import { savedDifferences } from "@/lib/postmortemConflict";
import type { IncidentUpdate } from "@/types";
import { fmt } from "@/components/incidentUi";
import { SlackText } from "@/components/SlackText";

// Fixed post-incident sections with static per-section guidance (single-tenant:
// hard-coded, NOT a section builder). The AI draft populates them; a human edits
// per section. Help text mirrors incident.io's inline prompts.
const FIELDS: { key: keyof api.PostmortemEdit; label: string; help: string }[] = [
  { key: "summary", label: "Summary", help: "What happened, in a few sentences a stakeholder can read. The timeline below is the detailed record." },
  { key: "impact", label: "Impact", help: "Who and what was affected — customers, systems, duration, scope." },
  { key: "root_cause", label: "Root cause", help: "The underlying cause. What actually broke, and why it broke now." },
  { key: "contributing_factors", label: "Contributing factors & learnings", help: "What made it worse or harder to resolve, and what we take away — including residual risk." },
];

export function PostmortemSection({
  incidentId,
  timeline,
  onAction,
}: {
  incidentId: string;
  /** Incident updates, embedded read-only beneath the Summary section. */
  timeline?: IncidentUpdate[];
  /** Called after each action here (generate, save, publish, action items), even a failed one: part of it may have been stored. */
  onAction?: () => void;
}) {
  const [pm, setPm] = useState<Postmortem | null>(null);
  const [loaded, setLoaded] = useState(false);
  // A failed load is not "there is none": it must not offer Generate draft, which rewrites a stored post-mortem (#773).
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadTry, setLoadTry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [edit, setEdit] = useState<api.PostmortemEdit | null>(null);
  // The updated_at the open edit started from; the save is refused if the draft has since moved on (#711).
  const [editBase, setEditBase] = useState<string | undefined>(undefined);
  const [changed, setChanged] = useState(false);

  useEffect(() => {
    let current = true;
    setLoaded(false);
    setLoadFailed(false);
    setErr(null);
    api
      .getPostmortem(incidentId)
      .then((p) => current && setPm(p))
      .catch((e) => {
        if (!current) return;
        setLoadFailed(true);
        setErr(String((e as Error).message));
      })
      .finally(() => current && setLoaded(true));
    return () => {
      current = false;
    };
  }, [incidentId, loadTry]);

  // Follow the page's own refresh, so this and the checklist above don't disagree when someone else
  // publishes (#777). Never under an open edit or a running action.
  const { tick } = useLive();
  const seenTick = useRef(tick);
  const idle = loaded && !busy && edit === null;
  useEffect(() => {
    if (!idle || seenTick.current === tick) return;
    seenTick.current = tick;
    return startLoad(
      () => api.getPostmortem(incidentId),
      (p) => {
        setPm(p);
        if (loadFailed) setErr(null);
        setLoadFailed(false);
      },
      () => {},
    );
  }, [incidentId, tick, idle, loadFailed]);

  function beginEdit(from: Postmortem) {
    setChanged(false);
    setEditBase(from.updated_at);
    setEdit({
      summary: from.summary,
      impact: from.impact,
      root_cause: from.root_cause,
      contributing_factors: from.contributing_factors,
      action_items: from.action_items.map((a) => ({ id: a.id, description: a.description })),
    });
  }

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
      onAction?.();
    }
  }

  if (!loaded) return <p className="text-sm text-muted-foreground">Loading post-mortem…</p>;

  if (!pm && loadFailed) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          Couldn't load the post-mortem{err ? ` (${err})` : ""}. It may exist, so Generate draft isn't offered.
        </p>
        <Button size="sm" variant="outline" onClick={() => setLoadTry((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  }

  if (!pm) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">No post-mortem yet.</p>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => run(async () => setPm(await api.generatePostmortem(incidentId)))}
        >
          {busy ? "Generating…" : "Generate draft"}
        </Button>
        {err && <p className="text-sm text-muted-foreground">Error: {err}</p>}
      </div>
    );
  }

  const published = pm.status === "published";
  const editing = edit !== null;
  // After a refused save, what the other person stored, shown beside each box it differs from (#772).
  const theirs = changed && edit ? savedDifferences(pm, edit) : null;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h4 className="text-base font-semibold tracking-tight">
          Post-mortem
        </h4>
        <Badge variant={published ? "default" : "outline"}>
          {published ? "Published" : "Draft"}
        </Badge>
      </div>

      {FIELDS.map((f) => (
        <div key={f.key} className="space-y-1">
          <div className="text-xs font-medium text-muted-foreground">{f.label}</div>
          <p className="text-[11px] leading-snug text-muted-foreground/80">{f.help}</p>
          {editing ? (
            <Textarea
              value={edit![f.key] as string}
              onChange={(e) => setEdit({ ...edit!, [f.key]: e.target.value })}
            />
          ) : (
            <p className="text-sm whitespace-pre-wrap">{(pm[f.key] as string) || "—"}</p>
          )}
          {theirs && f.key !== "action_items" && theirs.text[f.key] !== undefined && (
            <SavedVersion>
              <p className="whitespace-pre-wrap">{theirs.text[f.key] || "(empty)"}</p>
            </SavedVersion>
          )}
          {f.key === "summary" && timeline && timeline.length > 0 ? (
            <details className="mt-1 rounded-md bg-muted/40 px-3 py-2">
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                Incident timeline ({timeline.length})
              </summary>
              <ol className="mt-2 space-y-1.5">
                {timeline.map((u) => (
                  <li key={u.id} className="text-xs">
                    <time className="text-muted-foreground">{fmt(u.created_at)}</time>{" "}
                    <span className="text-muted-foreground">· {u.status}</span>
                    <div className="text-foreground"><SlackText text={u.body} /></div>
                  </li>
                ))}
              </ol>
            </details>
          ) : null}
        </div>
      ))}

      <Separator />

      <div className="space-y-2">
        <div className="text-xs font-medium text-muted-foreground">Action items</div>
        <p className="text-[11px] leading-snug text-muted-foreground/80">
          Concrete follow-ups to prevent recurrence or reduce impact. Each can be exported to Jira.
        </p>
        {editing ? (
          <ActionItemEditor
            items={edit!.action_items}
            onChange={(items) => setEdit({ ...edit!, action_items: items })}
          />
        ) : pm.action_items.length === 0 ? (
          <p className="text-sm text-muted-foreground">None.</p>
        ) : (
          <ul className="space-y-1">
            {pm.action_items.map((a) => (
              <li key={a.id} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={a.done}
                  disabled={busy}
                  onChange={(e) =>
                    run(async () => {
                      await api.toggleActionItem(a.id, e.target.checked);
                      setPm(await api.getPostmortem(incidentId));
                    })
                  }
                />
                <div className="min-w-0">
                  <span className={a.done ? "line-through text-muted-foreground" : ""}>
                    {a.description}
                  </span>
                  {a.jira_key && (
                    <span className="ml-2 rounded border px-1.5 py-0.5 text-[10px] leading-5 font-medium text-muted-foreground">
                      {a.jira_key}
                    </span>
                  )}
                  <ActionItemMeta
                    item={a}
                    onSaved={() => run(async () => setPm(await api.getPostmortem(incidentId)))}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
        {theirs?.actionItems && (
          <SavedVersion>
            {theirs.actionItems.length === 0 ? (
              <p>(none)</p>
            ) : (
              <ul className="list-disc space-y-1 pl-4">
                {theirs.actionItems.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            )}
          </SavedVersion>
        )}
      </div>

      {err && <p className="text-sm text-muted-foreground">Error: {err}</p>}

      {!published && changed && editing && (
        <p role="alert" className="text-sm text-destructive">
          Someone else saved this post-mortem while you were editing. Nothing of yours was saved, and your text is
          still in the boxes above. Where the saved version differs, it is shown under your text; saving again
          replaces it with yours.
        </p>
      )}
      {!published && (
        <div className="flex flex-wrap gap-2">
          {editing ? (
            <>
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    try {
                      const saved = await api.savePostmortem(incidentId, edit!, editBase);
                      setPm(saved);
                      setEdit(null);
                      setChanged(false);
                    } catch (e) {
                      if (!(e instanceof api.PostmortemChangedError)) throw e;
                      // Keep what was typed and show the newer copy beside it. The next save may only
                      // replace that copy once it is on screen, so if it can't be read, editBase stays
                      // as it was and saving again is refused again (#772).
                      const latest = await api.getPostmortem(incidentId).catch(() => null);
                      if (!latest) {
                        throw new Error(
                          "someone else saved this post-mortem while you were editing, and their version couldn't be loaded. Nothing was saved; press Save to try again.",
                        );
                      }
                      setPm(latest);
                      setEditBase(latest.updated_at);
                      setChanged(true);
                    }
                  })
                }
              >
                {busy ? "Saving…" : "Save"}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEdit(null)}>
                Cancel
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    // Start from what is stored now, not from the copy loaded when the tab opened (#711).
                    const latest = (await api.getPostmortem(incidentId)) ?? pm;
                    setPm(latest);
                    beginEdit(latest);
                  })
                }
              >
                Edit
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => run(async () => setPm(await api.generatePostmortem(incidentId)))}
              >
                {busy ? "Regenerating…" : "Regenerate"}
              </Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await api.publishPostmortem(incidentId);
                    setPm(await api.getPostmortem(incidentId));
                  })
                }
              >
                Publish
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The stored text for one part of the post-mortem, read-only, under the box it differs from. */
function SavedVersion({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-md bg-muted/40 px-3 py-2 text-sm">
      <div className="mb-1 text-xs font-medium text-muted-foreground">Saved version</div>
      {children}
    </div>
  );
}

function ActionItemEditor({
  items,
  onChange,
}: {
  items: api.PostmortemEdit["action_items"];
  onChange: (items: api.PostmortemEdit["action_items"]) => void;
}) {
  return (
    <div className="space-y-2">
      {items.map((it, i) => (
        <div key={i} className="flex gap-2">
          <Input
            value={it.description}
            onChange={(e) => {
              const next = [...items];
              next[i] = { ...it, description: e.target.value };
              onChange(next);
            }}
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange(items.filter((_, j) => j !== i))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button variant="outline" size="sm" onClick={() => onChange([...items, { description: "" }])}>
        Add action item
      </Button>
    </div>
  );
}
