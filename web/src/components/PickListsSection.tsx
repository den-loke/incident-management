import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { Hint } from "@/components/ui/page";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form";
import { applyRegions } from "@/types";

type Kind = "regions" | "components";

interface Item {
  id: string;
  label: string;
  position: number;
  archived: boolean;
}

const ERRORS: Record<string, string> = {
  label_required: "Give it a name.",
  label_too_long: "That name is too long (60 characters at most).",
  duplicate_label: "There is already one with that name.",
  too_many_items: "This list is full.",
  last_active_item: "Keep at least one that people can pick.",
  ids_must_list_every_item: "The list changed elsewhere. Reload the page.",
  not_found: "That item no longer exists. Reload the page.",
};

async function send(path: string, method: string, body: unknown): Promise<{ items: Item[] }> {
  const r = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = (await r.json().catch(() => ({}))) as { items?: Item[]; error?: string };
  if (!r.ok || !j.items) throw new Error((j.error && ERRORS[j.error]) || j.error || `Save failed (${r.status})`);
  return { items: j.items };
}

/**
 * Regions and components (#465): two editable pick lists. Optional: both start
 * with sensible defaults, so nobody has to visit this page. Any signed-in
 * member can edit; every change is in the audit log. Removing one archives it,
 * so incidents that already name it keep showing its name.
 */
export function PickListsSection() {
  return (
    <div className="space-y-8">
      <Hint>
        These are the regions and status-page components people pick when they declare an incident, edit one, or
        schedule maintenance. Both lists start with sensible defaults, so you only need this page to change them.
        Renaming changes the name everywhere; archiving takes it out of the pickers but incidents that already name it
        keep showing it.
      </Hint>
      <PickList
        kind="regions"
        title="Affected regions"
        description="An incident with no regions picked affects all of them, including any you add later."
      />
      <PickList
        kind="components"
        title="Components"
        description="The parts of the product on the Status page. An open incident marks the components it affects as degraded."
      />
    </div>
  );
}

function PickList({ kind, title, description }: { kind: Kind; title: string; description: string }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState("");
  const base = `/api/lists/${kind}`;

  useEffect(() => {
    fetch(base, { credentials: "same-origin" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`Could not load the ${kind}`);
        setItems(((await r.json()) as { items: Item[] }).items);
      })
      .catch((e) => setError(String((e as Error).message ?? e)));
  }, [base, kind]);

  async function run(fn: () => Promise<{ items: Item[] }>): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      const r = await fn();
      setItems(r.items);
      if (kind === "regions") applyRegions(r);
      return true;
    } catch (e) {
      setError(String((e as Error).message ?? e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (!items) {
    return error ? (
      <p role="alert" className="text-sm text-bad">{error}</p>
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  }

  const active = items.filter((i) => !i.archived);
  const archived = items.filter((i) => i.archived);

  function move(id: string, by: -1 | 1) {
    // Move among the active items; archived ones keep their place at the end.
    const ids = active.map((i) => i.id);
    const at = ids.indexOf(id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to], ids[at]];
    void run(() => send(`${base}/order`, "PUT", { ids: [...ids, ...archived.map((i) => i.id)] }));
  }

  return (
    <section className="space-y-3" aria-label={title}>
      <div>
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      <Card>
        <CardContent className="p-0">
          {active.map((item, i) => (
            <div key={item.id}>
              {i > 0 && <Separator />}
              <ItemRow
                item={item}
                busy={busy}
                first={i === 0}
                last={i === active.length - 1}
                onMove={(by) => move(item.id, by)}
                onRename={(label) => run(() => send(`${base}/${encodeURIComponent(item.id)}`, "PATCH", { label }))}
                onArchive={() => run(() => send(`${base}/${encodeURIComponent(item.id)}`, "PATCH", { archived: true }))}
              />
            </div>
          ))}
        </CardContent>
      </Card>
      <form
        className="flex gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await run(() => send(base, "POST", { label: adding }))) setAdding("");
        }}
      >
        <Input
          aria-label={`New ${kind === "regions" ? "region" : "component"} name`}
          placeholder={kind === "regions" ? "New region, e.g. New Zealand" : "New component, e.g. Gift cards"}
          value={adding}
          maxLength={60}
          onChange={(e) => setAdding(e.target.value)}
          disabled={busy}
        />
        <Button type="submit" disabled={busy || !adding.trim()}>Add</Button>
      </form>
      {archived.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">Archived</p>
          {archived.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
              <span>{item.label}</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void run(() => send(`${base}/${encodeURIComponent(item.id)}`, "PATCH", { archived: false }))}
              >
                Restore
              </Button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ItemRow({
  item,
  busy,
  first,
  last,
  onMove,
  onRename,
  onArchive,
}: {
  item: Item;
  busy: boolean;
  first: boolean;
  last: boolean;
  onMove: (by: -1 | 1) => void;
  onRename: (label: string) => Promise<boolean>;
  onArchive: () => void;
}) {
  const [label, setLabel] = useState(item.label);
  useEffect(() => setLabel(item.label), [item.label]);
  const dirty = label.trim() !== item.label;
  return (
    <form
      className="flex flex-wrap items-center gap-2 px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty) void onRename(label);
      }}
    >
      <Input
        aria-label={`Name of ${item.label}`}
        className="min-w-0 flex-1"
        value={label}
        maxLength={60}
        onChange={(e) => setLabel(e.target.value)}
        disabled={busy}
      />
      {dirty && (
        <Button type="submit" size="sm" disabled={busy || !label.trim()}>
          Rename
        </Button>
      )}
      <Button type="button" size="sm" variant="ghost" aria-label={`Move ${item.label} up`} disabled={busy || first} onClick={() => onMove(-1)}>
        <ArrowUp className="h-4 w-4" />
      </Button>
      <Button type="button" size="sm" variant="ghost" aria-label={`Move ${item.label} down`} disabled={busy || last} onClick={() => onMove(1)}>
        <ArrowDown className="h-4 w-4" />
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onArchive}>
        Archive
      </Button>
    </form>
  );
}
