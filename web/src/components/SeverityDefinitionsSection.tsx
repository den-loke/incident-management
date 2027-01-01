import { useEffect, useState } from "react";
import { fmt } from "@/lib/format";
import { Hint } from "@/components/ui/page";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/form";
import {
  applySeverityDefinitions,
  type IncidentSeverity,
  type SeverityDefinitionTier,
  type SeverityDefinitionsView,
} from "@/types";

type Draft = Record<string, { short: string; full: string }>;

const ERRORS: Record<string, string> = {
  short_and_full_required: "Each tier needs a one-line and a full definition.",
  short_too_long: "A one-line definition is too long.",
  full_too_long: "A full definition is too long.",
  invalid_severity: "That severity isn’t in the current scale. Reload the page.",
};

function draftFrom(view: SeverityDefinitionsView): Draft {
  return Object.fromEntries(view.tiers.map((t) => [t.value, { short: t.short, full: t.full }]));
}

/**
 * Severity definitions (#383): what each tier means for this team. Optional:
 * every tier ships with a default, so nobody has to visit this page. Any
 * signed-in member can edit; each change is in the audit log and never
 * touches existing incidents.
 */
export function SeverityDefinitionsSection() {
  const [view, setView] = useState<SeverityDefinitionsView | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/severity-definitions", { credentials: "same-origin" })
      .then(async (r) => {
        if (!r.ok) throw new Error("Could not load the severity definitions");
        const v = (await r.json()) as SeverityDefinitionsView;
        setView(v);
        setDraft(draftFrom(v));
      })
      .catch((e) => setError(String((e as Error).message ?? e)));
  }, []);

  function edit(sev: IncidentSeverity, patch: Partial<{ short: string; full: string }>) {
    setSaved(false);
    setDraft((d) => ({ ...d, [sev]: { ...d[sev], ...patch } }));
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!view) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      // Only the tiers this person edited, so a save never puts back the old
      // text of a tier someone else changed meanwhile (#788).
      const definitions = view.tiers
        .filter((t) => draft[t.value] && (draft[t.value].short !== t.short || draft[t.value].full !== t.full))
        .map((t) => ({ severity: t.value, ...draft[t.value] }));
      if (definitions.length === 0) return;
      const r = await fetch("/api/severity-definitions", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ definitions }),
      });
      const j = (await r.json().catch(() => ({}))) as SeverityDefinitionsView & { error?: string };
      if (!r.ok) throw new Error((j.error && ERRORS[j.error]) || j.error || `Save failed (${r.status})`);
      setView(j);
      setDraft(draftFrom(j));
      applySeverityDefinitions(j);
      setSaved(true);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  }

  if (!view) {
    return error ? (
      <p role="alert" className="text-sm text-bad">{error}</p>
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  }

  const dirty = view.tiers.some((t) => draft[t.value]?.short !== t.short || draft[t.value]?.full !== t.full);

  return (
    <form className="space-y-5" onSubmit={save}>
      <Hint>
        These show wherever someone picks a severity: the declare forms in Slack and here, the severity control, and
        the tools AI agents use. Every tier has a sensible default, so you only need this page to change the wording.
        Changes apply to new choices only; existing incidents keep their severity.
      </Hint>
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      <Card>
        <CardContent className="p-0">
          {view.tiers.map((t, i) => (
            <TierEditor
              key={t.value}
              tier={t}
              first={i === 0}
              value={draft[t.value] ?? { short: t.short, full: t.full }}
              shortMax={view.short_max}
              fullMax={view.full_max}
              onChange={(patch) => edit(t.value, patch)}
            />
          ))}
        </CardContent>
      </Card>
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={busy || !dirty}>{busy ? "Saving…" : "Save definitions"}</Button>
        {saved && !dirty && <p role="status" className="text-sm text-muted-foreground">Saved.</p>}
      </div>
    </form>
  );
}

function TierEditor({
  tier,
  first,
  value,
  shortMax,
  fullMax,
  onChange,
}: {
  tier: SeverityDefinitionTier;
  first: boolean;
  value: { short: string; full: string };
  shortMax: number;
  fullMax: number;
  onChange: (patch: Partial<{ short: string; full: string }>) => void;
}) {
  const isDefault = value.short === tier.default_short && value.full === tier.default_full;
  const shortId = `sev-short-${tier.value}`;
  const fullId = `sev-full-${tier.value}`;
  return (
    <div>
      {!first && <Separator />}
      <div className="space-y-3 px-4 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-sm font-medium">
            {tier.label} <span className="font-normal text-muted-foreground">· {tier.marker}</span>
          </p>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{tier.customized && tier.updated_at ? `Edited ${fmt(tier.updated_at)}` : "Default"}</span>
            {!isDefault && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onChange({ short: tier.default_short, full: tier.default_full })}
              >
                Use default
              </Button>
            )}
          </div>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={shortId} className="text-xs font-medium">
            One line, shown under the option in Slack ({value.short.length}/{shortMax})
          </label>
          <Input
            id={shortId}
            required
            maxLength={shortMax}
            value={value.short}
            onChange={(e) => onChange({ short: e.target.value })}
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={fullId} className="text-xs font-medium">
            Full definition ({value.full.length}/{fullMax})
          </label>
          <Textarea
            id={fullId}
            required
            rows={3}
            maxLength={fullMax}
            value={value.full}
            onChange={(e) => onChange({ full: e.target.value })}
          />
        </div>
      </div>
    </div>
  );
}
