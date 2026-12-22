import { useEffect, useMemo, useRef, useState } from "react";
import { Input } from "@/components/ui/form";
import { cn } from "@/lib/utils";
import { fetchPeople, type Person } from "@/lib/api";

const SLACK_ID = /^[UW][A-Z0-9]{6,}$/;

/**
 * Pick a person from the Slack workspace by name. Type to search; a pasted
 * Slack user id (U…) also works. `exclude` hides people who are already added.
 */
export function PersonPicker({
  value,
  onChange,
  exclude = [],
  placeholder = "Search people by name…",
  id,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  exclude?: string[];
  placeholder?: string;
  id?: string;
}) {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetchPeople()
      .then(setPeople)
      .catch(() => setLoadErr(true));
  }, []);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const selected = value ? people?.find((p) => p.id === value) ?? { id: value, name: value } : null;

  const matches = useMemo(() => {
    const skip = new Set(exclude);
    const q = query.trim().toLowerCase();
    const list = (people ?? []).filter((p) => !skip.has(p.id));
    const hits = q ? list.filter((p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase() === q) : list;
    return hits.slice(0, 8);
  }, [people, exclude, query]);

  const rawId = SLACK_ID.test(query.trim()) && !matches.some((m) => m.id === query.trim()) ? query.trim() : null;

  function choose(id: string) {
    onChange(id);
    setQuery("");
    setOpen(false);
  }

  if (selected) {
    return (
      <div className="flex h-9 items-center justify-between gap-2 rounded-md bg-muted px-3 text-sm">
        <span className="truncate">
          <span className="font-medium">{selected.name}</span>
          {selected.name !== selected.id ? <span className="ml-2 text-xs text-muted-foreground">{selected.id}</span> : null}
        </span>
        <button
          type="button"
          className="text-xs text-muted-foreground hover:text-foreground"
          onClick={() => onChange(null)}
          aria-label="Clear selection"
        >
          Change
        </button>
      </div>
    );
  }

  const options = [...matches.map((m) => ({ id: m.id, label: m.name, sub: m.id })), ...(rawId ? [{ id: rawId, label: `Use Slack ID ${rawId}`, sub: "" }] : [])];

  return (
    <div className="relative" ref={boxRef}>
      <Input
        id={id}
        value={query}
        placeholder={loadErr ? "Paste a Slack user ID (U…)" : placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((a) => Math.min(a + 1, options.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === "Enter" && options[active]) {
            e.preventDefault();
            choose(options[active].id);
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
      />
      {open && (options.length > 0 || people) ? (
        <ul
          role="listbox"
          className="absolute z-20 mt-1 max-h-64 w-full overflow-auto rounded-md bg-popover p-1 text-sm shadow-lg ring-1 ring-border"
        >
          {options.length === 0 ? (
            <li className="px-2.5 py-2 text-muted-foreground">
              {query ? "No one matches. You can also paste a Slack user ID." : "Everyone is already added."}
            </li>
          ) : (
            options.map((o, i) => (
              <li
                key={o.id}
                role="option"
                aria-selected={i === active}
                className={cn(
                  "flex cursor-pointer items-center justify-between gap-3 rounded px-2.5 py-1.5",
                  i === active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                )}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(o.id);
                }}
              >
                <span className="truncate">{o.label}</span>
                {o.sub ? <span className="shrink-0 text-xs text-muted-foreground">{o.sub}</span> : null}
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}
