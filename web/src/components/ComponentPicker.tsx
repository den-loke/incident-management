import { cn } from "@/lib/utils";

/** The status-page components, as the pickers need them. */
export interface PickableComponent {
  id: string;
  name: string;
  /** Archived (#465): named on incidents that have it, never offered. */
  archived_at?: string | null;
}

/** Keep only ids people can still pick (drops archived and unknown ones). */
export function pickableIds(ids: readonly string[], all: readonly PickableComponent[]): string[] {
  return ids.filter((id) => all.some((c) => c.id === id && !c.archived_at));
}

/** "Ordering, Payments", or "None marked". */
export function componentsLabel(ids: readonly string[] | undefined, all: readonly PickableComponent[]): string {
  if (!ids || ids.length === 0) return "None marked";
  return ids.map((id) => all.find((c) => c.id === id)?.name ?? id).join(", ");
}

/**
 * Toggle chips for marking which status-page components an incident affects.
 * Nothing ticked is fine: no component is marked.
 */
export function ComponentPicker({
  all,
  value,
  onChange,
  disabled,
}: {
  all: readonly PickableComponent[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const active = all.filter((c) => !c.archived_at);
  if (active.length === 0) return <p className="text-xs text-muted-foreground">No components set up.</p>;
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Affected components">
      {active.map((c) => {
        const on = value.includes(c.id);
        return (
          <button
            key={c.id}
            type="button"
            disabled={disabled}
            aria-pressed={on}
            onClick={() => onChange(active.map((x) => x.id).filter((id) => (id === c.id ? !on : value.includes(id))))}
            className={cn(
              "h-8 rounded-full px-3 text-sm transition-colors disabled:opacity-50",
              on ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent",
            )}
          >
            {c.name}
          </button>
        );
      })}
    </div>
  );
}
