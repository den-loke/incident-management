import { fmtDate } from "@/lib/format";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronUp } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Select, Textarea } from "@/components/ui/form";
import { EmptyState, Field, Hint, Section } from "@/components/ui/page";
import { cn } from "@/lib/utils";
import {
  REQUEST_STATUSES,
  REQUEST_STATUS_LABEL,
  deleteFeatureRequest,
  listFeatureRequests,
  submitFeatureRequest,
  updateFeatureRequest,
  voteFeatureRequest,
  type FeatureRequest,
  type FeatureRequestList,
  type RequestStatus,
} from "@/lib/api";

const TITLE_MAX = 140;
const DETAILS_MAX = 4000;

type Sort = "votes" | "new";
type Filter = "active" | "all" | RequestStatus;

/** Words that carry meaning, for the "already asked?" match while typing. */
function keywords(s: string): string[] {
  const stop = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "when", "should", "would", "could", "add", "make", "able", "can"]);
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !stop.has(w));
}

/** Requests whose title shares a meaningful word with what's being typed. */
export function similarRequests(title: string, all: FeatureRequest[], limit = 3): FeatureRequest[] {
  const words = keywords(title);
  if (words.length === 0) return [];
  return all
    .map((r) => {
      const hay = keywords(`${r.title} ${r.details ?? ""}`);
      const score = words.filter((w) => hay.some((h) => h.startsWith(w) || w.startsWith(h))).length;
      return { r, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.r.votes - a.r.votes)
    .slice(0, limit)
    .map((x) => x.r);
}

function statusTone(s: RequestStatus): string {
  switch (s) {
    case "planned":
    case "in_progress":
      return "bg-foreground text-background";
    case "done":
      return "bg-muted text-foreground";
    case "declined":
      return "bg-muted text-muted-foreground line-through";
    default:
      return "bg-secondary text-secondary-foreground";
  }
}

function VoteButton({ r, onVote }: { r: FeatureRequest; onVote: (r: FeatureRequest) => void }) {
  return (
    <button
      type="button"
      onClick={() => onVote(r)}
      aria-pressed={r.voted}
      aria-label={r.voted ? `Remove your upvote (${r.votes} votes)` : `Upvote (${r.votes} votes)`}
      title={r.voted ? "You upvoted this. Click to remove your vote." : "Upvote this request"}
      className={cn(
        "flex h-14 w-12 shrink-0 flex-col items-center justify-center rounded-md text-sm font-semibold transition-colors",
        r.voted ? "bg-primary text-primary-foreground hover:bg-primary/90" : "bg-muted text-foreground hover:bg-accent",
      )}
    >
      <ChevronUp className="h-4 w-4" aria-hidden />
      <span className="tabular-nums">{r.votes}</span>
    </button>
  );
}

export function FeatureRequestsSection() {
  const [data, setData] = useState<FeatureRequestList>({ requests: [], user_names: {}, can_triage: false, viewer: "" });
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [sort, setSort] = useState<Sort>("votes");
  const [filter, setFilter] = useState<Filter>("active");
  const [title, setTitle] = useState("");
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  // The list comes first; the form opens from a button (#218).
  const [suggesting, setSuggesting] = useState(false);
  const [focusId] = useState(() => new URLSearchParams(window.location.search).get("id"));
  const focusRef = useRef<HTMLDivElement | null>(null);

  async function load() {
    setLoadError("");
    try {
      setData(await listFeatureRequests());
      setLoaded(true);
    } catch (e) {
      setLoadError(String((e as Error).message ?? e));
    }
  }
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    if (loaded && focusRef.current) focusRef.current.scrollIntoView({ block: "center" });
  }, [loaded]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: data.requests.length, active: 0 };
    for (const r of data.requests) {
      c[r.status] = (c[r.status] ?? 0) + 1;
      if (r.status !== "done" && r.status !== "declined") c.active++;
    }
    return c;
  }, [data.requests]);

  const shown = useMemo(() => {
    const list = data.requests.filter((r) => {
      if (filter === "all") return true;
      if (filter === "active") return r.status !== "done" && r.status !== "declined";
      return r.status === filter;
    });
    return [...list].sort((a, b) =>
      sort === "new"
        ? b.created_at.localeCompare(a.created_at)
        : b.votes - a.votes || b.created_at.localeCompare(a.created_at),
    );
  }, [data.requests, filter, sort]);

  const similar = useMemo(() => similarRequests(title, data.requests), [title, data.requests]);
  // No counts until a load has worked: a 0 would say there are none (#793).
  const count = (key: string) => (loaded ? ` (${counts[key] ?? 0})` : "");
  const who = (id: string) => (id === data.viewer ? "you" : data.user_names[id] ?? id);

  function patchLocal(id: string, change: Partial<FeatureRequest>) {
    setData((d) => ({ ...d, requests: d.requests.map((r) => (r.id === id ? { ...r, ...change } : r)) }));
  }

  async function vote(r: FeatureRequest) {
    const voted = !r.voted;
    patchLocal(r.id, { voted, votes: r.votes + (voted ? 1 : -1) });
    try {
      const out = await voteFeatureRequest(r.id, voted);
      patchLocal(r.id, out);
    } catch (e) {
      patchLocal(r.id, { voted: r.voted, votes: r.votes });
      setError(String((e as Error).message ?? e));
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await submitFeatureRequest(title, details);
      setTitle("");
      setDetails("");
      setSort("new");
      setFilter("active");
      setSuggesting(false);
      await load();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(r: FeatureRequest, status: RequestStatus) {
    setError("");
    try {
      await updateFeatureRequest(r.id, { status });
      patchLocal(r.id, { status });
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  }

  async function remove(r: FeatureRequest) {
    if (!window.confirm(`Delete “${r.title}”? Its ${r.votes} vote${r.votes === 1 ? "" : "s"} go with it.`)) return;
    setError("");
    try {
      await deleteFeatureRequest(r.id);
      setData((d) => ({ ...d, requests: d.requests.filter((x) => x.id !== r.id) }));
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  }

  return (
    <div className="space-y-8">
      <Hint>
        Suggest a feature or an improvement to this incident tool, and upvote the ones you want too. Everyone signed in
        sees every request. You get one vote per request: click the arrow to add it, click again to take it back. Your
        own request starts with your vote. Engineering moves requests to Planned, In progress, Done or Declined, and the
        person who asked gets a Slack message when that happens. You can also add one from Slack with{" "}
        <code className="rounded bg-background px-1 py-0.5 text-xs">/incident request your idea</code>.
      </Hint>

      {error && (
        <p role="alert" className="text-sm text-bad">
          {error}
        </p>
      )}

      {suggesting ? (
      <Section title="Suggest something" description="Check the list first: if it's already there, upvote it instead.">
        <form className="max-w-2xl space-y-3" onSubmit={submit}>
          <Field label="What would you like?" hint={`${title.length}/${TITLE_MAX}`}>
            <Input
              required
              maxLength={TITLE_MAX}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Show how long each incident status lasted"
            />
          </Field>
          {similar.length > 0 && (
            <div className="rounded-md bg-muted/60 px-3.5 py-3 text-sm">
              <p className="mb-2 text-muted-foreground">Already asked? Upvote one of these instead:</p>
              <ul className="space-y-1.5">
                {similar.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate">{r.title}</span>
                    <Button type="button" size="sm" variant={r.voted ? "default" : "outline"} onClick={() => void vote(r)}>
                      <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                      {r.votes}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Field label="Details (optional)" hint="What problem would it solve? When did you last need it?">
            <Textarea maxLength={DETAILS_MAX} value={details} onChange={(e) => setDetails(e.target.value)} rows={3} />
          </Field>
          <Button type="submit" disabled={busy || !title.trim()}>
            {busy ? "Adding…" : "Add request"}
          </Button>
        </form>
      </Section>

      ) : null}

      <Section
        title="Requests"
        description="Sorted by votes so the most wanted ideas are on top. Done and declined ones are under All."
        action={
          <>
            <Button size="sm" onClick={() => setSuggesting((v) => !v)} aria-expanded={suggesting}>
              {suggesting ? "Close" : "Suggest something"}
            </Button>
            <Select aria-label="Filter by status" value={filter} onChange={(e) => setFilter(e.target.value as Filter)} className="h-8 w-auto">
              <option value="active">Active{count("active")}</option>
              <option value="all">All{count("all")}</option>
              {REQUEST_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {REQUEST_STATUS_LABEL[s]}{count(s)}
                </option>
              ))}
            </Select>
            <div className="flex rounded-md bg-muted p-0.5" role="group" aria-label="Sort">
              {(["votes", "new"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSort(s)}
                  aria-pressed={sort === s}
                  className={cn(
                    "rounded px-2.5 py-1 text-xs font-medium",
                    sort === s ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {s === "votes" ? "Most votes" : "Newest"}
                </button>
              ))}
            </div>
          </>
        }
      >
        {loadError && (
          <div className="mb-4 flex flex-wrap items-center gap-3 text-sm" role="alert">
            <span className="text-bad">
              {loaded ? "Couldn’t refresh requests (showing the last list)" : "Couldn’t load requests"}: {loadError}
            </span>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        )}
        {(loaded || !loadError) && <Card>
          <CardContent className="p-0">
            {!loaded ? (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground">Loading…</p>
            ) : shown.length === 0 ? (
              <EmptyState title={data.requests.length === 0 ? "No requests yet" : "Nothing with this status"}>
                {data.requests.length === 0
                  ? "Be the first: press Suggest something."
                  : "Pick All in the filter to see every request."}
              </EmptyState>
            ) : (
              shown.map((r, i) => {
                const mine = r.created_by === data.viewer;
                const canEdit = data.can_triage || (mine && r.status === "open");
                return (
                  <div key={r.id} ref={r.id === focusId ? focusRef : undefined}>
                    {i > 0 && <Separator />}
                    <div className={cn("flex gap-4 px-4 py-4", r.id === focusId && "bg-muted/50")}>
                      <VoteButton r={r} onVote={(x) => void vote(x)} />
                      <div className="min-w-0 flex-1">
                        {editing === r.id ? (
                          <EditForm
                            r={r}
                            onCancel={() => setEditing(null)}
                            onSave={async (t, d) => {
                              await updateFeatureRequest(r.id, { title: t, details: d });
                              patchLocal(r.id, { title: t, details: d || null });
                              setEditing(null);
                            }}
                          />
                        ) : (
                          <>
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="text-sm font-medium">{r.title}</p>
                              <Badge className={cn("border-transparent", statusTone(r.status))}>{REQUEST_STATUS_LABEL[r.status]}</Badge>
                            </div>
                            {r.details && (
                              <p className="mt-1 whitespace-pre-wrap text-sm text-muted-foreground">{r.details}</p>
                            )}
                            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                              <span>
                                Asked by {who(r.created_by)} · {fmtDate(r.created_at)}
                              </span>
                              {data.can_triage && (
                                <Select
                                  aria-label={`Status of ${r.title}`}
                                  value={r.status}
                                  onChange={(e) => void setStatus(r, e.target.value as RequestStatus)}
                                  className="h-7 w-auto px-2 text-xs"
                                >
                                  {REQUEST_STATUSES.map((s) => (
                                    <option key={s} value={s}>
                                      {REQUEST_STATUS_LABEL[s]}
                                    </option>
                                  ))}
                                </Select>
                              )}
                              {canEdit && (
                                <>
                                  <button type="button" className="hover:text-foreground" onClick={() => setEditing(r.id)}>
                                    Edit
                                  </button>
                                  <button type="button" className="hover:text-foreground" onClick={() => void remove(r)}>
                                    Delete
                                  </button>
                                </>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>}
        {!data.can_triage && loaded && (
          <p className="mt-3 text-xs text-muted-foreground">
            Only the Engineering team changes a request's status. You can edit or delete your own while it's still Open.
          </p>
        )}
      </Section>
    </div>
  );
}

function EditForm({
  r,
  onSave,
  onCancel,
}: {
  r: FeatureRequest;
  onSave: (title: string, details: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(r.title);
  const [details, setDetails] = useState(r.details ?? "");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="space-y-2"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr("");
        try {
          await onSave(title.trim(), details.trim());
        } catch (x) {
          setErr(String((x as Error).message ?? x));
          setBusy(false);
        }
      }}
    >
      <Input aria-label="Title" required maxLength={TITLE_MAX} value={title} onChange={(e) => setTitle(e.target.value)} />
      <Textarea aria-label="Details" maxLength={DETAILS_MAX} rows={3} value={details} onChange={(e) => setDetails(e.target.value)} />
      {err && <p className="text-xs text-bad">{err}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || !title.trim()}>
          Save
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
