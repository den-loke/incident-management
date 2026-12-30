import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form";
import { PersonPicker } from "@/components/PersonPicker";
import * as api from "@/lib/api";
import { fmtDueDay, isOverdue } from "@/lib/format";

export interface OwnedItem {
  id: string;
  owner: string | null;
  owner_slack_id?: string | null;
  due_at?: string | null;
  done: boolean;
}

/** The <input type=date> value (YYYY-MM-DD) for a stored ISO time. */
function dayOf(iso: string | null | undefined): string {
  return iso ? iso.slice(0, 10) : "";
}

/**
 * Owner and due date for one post-mortem action item: a summary line with an
 * Overdue badge, and a small inline editor (#283). Saves only what changed.
 */
export function ActionItemMeta({ item, onSaved }: { item: OwnedItem; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [owner, setOwner] = useState<string | null>(item.owner_slack_id ?? null);
  const [due, setDue] = useState(dayOf(item.due_at));
  const [names, setNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api.fetchPeople().then((ps) => setNames(Object.fromEntries(ps.map((p) => [p.id, p.name])))).catch(() => {});
  }, []);
  useEffect(() => {
    setOwner(item.owner_slack_id ?? null);
    setDue(dayOf(item.due_at));
  }, [item.owner_slack_id, item.due_at]);

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const patch: { owner_slack_id?: string | null; due_at?: string | null } = {};
      if (owner !== (item.owner_slack_id ?? null)) patch.owner_slack_id = owner;
      if (due !== dayOf(item.due_at)) patch.due_at = due ? `${due}T12:00:00.000Z` : null;
      if (Object.keys(patch).length) await api.patchActionItem(item.id, patch);
      setEditing(false);
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const ownerName = item.owner_slack_id ? (names[item.owner_slack_id] ?? item.owner_slack_id) : item.owner;
  const overdue = isOverdue(item);

  return (
    <div className="mt-0.5 text-xs text-muted-foreground">
      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        <span>{ownerName ? `Owner ${ownerName}` : "No owner"}</span>
        <span>·</span>
        <span>{item.due_at ? `Due ${fmtDueDay(item.due_at)}` : "No due date"}</span>
        {overdue ? <Badge>Overdue</Badge> : null}
        {!item.done ? (
          <button type="button" className="underline underline-offset-2 hover:text-foreground hover:no-underline" onClick={() => setEditing((v) => !v)}>
            {editing ? "Cancel" : "Set owner / due date"}
          </button>
        ) : null}
      </span>
      {editing ? (
        <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_auto_auto] sm:items-center">
          <PersonPicker value={owner} onChange={setOwner} placeholder="Owner (search people)…" />
          <Input type="date" className="h-9 w-auto" value={due} onChange={(e) => setDue(e.target.value)} aria-label="Due date" />
          <Button size="sm" disabled={busy} onClick={() => void save()}>
            Save
          </Button>
          {err ? <p className="sm:col-span-3 text-destructive">Couldn't save ({err}).</p> : null}
        </div>
      ) : null}
    </div>
  );
}
