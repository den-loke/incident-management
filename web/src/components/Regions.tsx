import { Globe2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { REGIONS, activeRegions, type RegionId } from "@/types";

/** "All regions", or e.g. "Australia, UK". */
export function regionsLabel(regions: readonly string[] | undefined): string {
  if (!regions || regions.length === 0) return "All regions";
  return regions.map((id) => REGIONS.find((r) => r.id === id)?.label ?? id).join(", ");
}

/** Compact, quiet label for lists: a globe and the region names. */
export function RegionsTag({ regions, className }: { regions?: readonly string[]; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs text-muted-foreground", className)}>
      <Globe2 className="h-3 w-3 shrink-0" aria-hidden />
      {regionsLabel(regions)}
    </span>
  );
}

/**
 * Toggle chips for picking affected regions. Nothing picked means all regions,
 * so "All regions" is its own chip that clears the selection.
 */
export function RegionPicker({
  value,
  onChange,
  disabled,
}: {
  value: RegionId[];
  onChange: (next: RegionId[]) => void;
  disabled?: boolean;
}) {
  const chip = (active: boolean) =>
    cn(
      "h-8 rounded-full px-3 text-sm transition-colors disabled:opacity-50",
      active ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent",
    );
  function toggle(id: RegionId) {
    const next = value.includes(id) ? value.filter((r) => r !== id) : [...value, id];
    // Picking every active region is the same as all regions.
    const active = activeRegions();
    const ordered = active.map((r) => r.id).filter((r) => next.includes(r));
    onChange(ordered.length === active.length ? [] : ordered);
  }
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Affected regions">
      <button type="button" disabled={disabled} className={chip(value.length === 0)} aria-pressed={value.length === 0} onClick={() => onChange([])}>
        All regions
      </button>
      {activeRegions().map((r) => (
        <button
          key={r.id}
          type="button"
          disabled={disabled}
          className={chip(value.includes(r.id))}
          aria-pressed={value.includes(r.id)}
          onClick={() => toggle(r.id)}
        >
          {r.label}
        </button>
      ))}
    </div>
  );
}
