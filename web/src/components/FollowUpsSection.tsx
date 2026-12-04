import { EmptyState } from "@/components/ui/page";
import { useCallback, useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Select } from "@/components/ui/form";
import * as api from "@/lib/api";
import type { FollowUp } from "@/types";
import { Link } from "@/lib/router";
import { ActionItemMeta } from "@/components/ActionItemMeta";

function FollowUps() {
  const [items, setItems] = useState<FollowUp[]>([]);
  const [onlyOpen, setOnlyOpen] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback((open: boolean) => {
    api.fetchFollowUps(open).then(setItems).catch((e) => setErr(String((e as Error).message)));
  }, []);
  useEffect(() => load(onlyOpen), [load, onlyOpen]);

  async function toggle(f: FollowUp) {
    const done = !f.done;
    setErr(null);
    setItems((all) => all.map((x) => (x.id === f.id ? { ...x, done } : x)));
    try {
      await api.toggleActionItem(f.id, done);
    } catch (e) {
      setItems((all) => all.map((x) => (x.id === f.id ? { ...x, done: f.done } : x)));
      setErr(String((e as Error).message));
    }
  }

  return (
    <div className="mb-10">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h2 className="text-base font-semibold tracking-tight">Action items</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Fixes agreed in post-mortems so the same thing doesn’t happen again. Tick them off here, or open the incident for its post-mortem. Past incidents are on the Incidents page.
          </p>
        </div>
        <Select className="h-8 w-auto" value={onlyOpen ? "open" : "all"} onChange={(e) => setOnlyOpen(e.target.value === "open")}>
          <option value="open">Outstanding</option>
          <option value="all">All</option>
        </Select>
      </div>
      <Card>
        <CardContent className="p-0">
          {err ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Error: {err}</p>
          ) : items.length === 0 ? (
            <EmptyState title={onlyOpen ? "Nothing outstanding" : "No action items yet"}>
              Action items are added in an incident’s post-mortem (open a resolved incident, then its Post-mortem section).
            </EmptyState>
          ) : (
            items.map((f, i) => (
              <div key={f.id}>
                {i > 0 && <Separator />}
                <div className="flex items-start gap-3 px-4 py-2.5">
                  <input
                    type="checkbox"
                    className="mt-1 h-4 w-4 shrink-0 accent-foreground"
                    checked={f.done}
                    onChange={() => void toggle(f)}
                    aria-label={`Mark done: ${f.description}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className={f.done ? "text-sm text-muted-foreground line-through" : "text-sm"}>{f.description}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      <Link to={`/incidents/${f.incident_id}`} className="underline underline-offset-2 hover:text-foreground hover:no-underline">
                        {f.incident_name}
                      </Link>
                      {f.jira_key ? ` · ${f.jira_key}` : ""}
                    </p>
                    <ActionItemMeta item={f} onSaved={() => load(onlyOpen)} />
                  </div>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function FollowUpsSection() {
  return <FollowUps />;
}
