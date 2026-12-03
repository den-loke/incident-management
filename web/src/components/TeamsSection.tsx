import { useCallback, useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form";
import * as api from "@/lib/api";
import type { Team } from "@/types";
import { uname } from "@/lib/utils";

/**
 * Add/remove controls for a team on the app-managed fallback list (no usable
 * Slack group). Hidden while a Slack group manages the team.
 */
function AppMemberEditor({ t, names, onChanged }: { t: Team; names?: Record<string, string>; onChanged: () => void }) {
  const [newId, setNewId] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await f();
      onChanged();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2 space-y-2">
      {t.members.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {t.members.map((m) => (
            <Button
              key={m}
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={`Remove ${uname(m, names)}`}
              onClick={() => run(() => api.removeTeamMember(t.key, m))}
            >
              {uname(m, names)} ×
            </Button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs text-muted-foreground">
          Slack user ID
          <Input className="mt-0.5 w-40" placeholder="U0123ABC456" value={newId} onChange={(e) => setNewId(e.target.value.trim())} />
        </label>
        <Button
          size="sm"
          disabled={busy || !newId}
          onClick={() =>
            run(async () => {
              await api.addTeamMember(t.key, newId);
              setNewId("");
            })
          }
        >
          Add member
        </Button>
      </div>
      {err && <p className="text-xs text-muted-foreground">Error: {err}</p>}
    </div>
  );
}

function TeamRow({ t, names, onChanged }: { t: Team; names?: Record<string, string>; onChanged: () => void }) {
  const appManaged = t.source === "app";
  return (
    <div className="px-4 py-3 text-sm">
      <div className="flex items-center gap-2">
        <span className="font-medium">{t.label}</span>
        {t.configured ? (
          <Badge variant="outline">{t.members.length} member{t.members.length === 1 ? "" : "s"}</Badge>
        ) : (
          <Badge variant="outline">not linked</Badge>
        )}
        {appManaged && <Badge variant="outline">managed here</Badge>}
      </div>
      {appManaged ? (
        <>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t.usergroup_id
              ? "The linked Slack group is unavailable (deleted, or deactivated on Slack’s free plan), so members are managed here."
              : "No Slack group linked, so members are managed here."}
            {t.key === "stakeholders" && " This is the same list as the Home-tab opt-ins."}
          </p>
          <AppMemberEditor t={t} names={names} onChanged={onChanged} />
        </>
      ) : (
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t.members.length > 0
            ? t.members.map((m) => uname(m, names)).join(", ")
            : "Linked, but the group has no members (or membership couldn’t be read)."}
        </p>
      )}
    </div>
  );
}

export function TeamsSection() {
  const [teams, setTeams] = useState<Team[]>([]);
  const [optins, setOptins] = useState<string[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .fetchTeams()
      .then((r) => {
        setTeams(r.teams);
        setOptins(r.stakeholder_optins);
        setNames(r.user_names ?? {});
      })
      .catch((e) => setErr(String((e as Error).message)))
      .finally(() => setLoaded(true));
  }, []);

  useEffect(load, [load]);

  if (err) return null; // teams are supplementary; don't blow up the page
  if (!loaded) return null;

  return (
    <div className="space-y-6">
      <section>
        <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Response teams <span className="opacity-70">(linked Slack groups · managed in Slack when available)</span>
        </h2>
        <Card>
          <CardContent className="p-0">
            {teams.map((t, i) => (
              <div key={t.key}>
                {i > 0 && <Separator />}
                <TeamRow t={t} names={names} onChanged={load} />
              </div>
            ))}
          </CardContent>
        </Card>
      </section>

      <section>
        <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Stakeholder opt-ins <span className="opacity-70">(via the Slack Home tab)</span>
        </h2>
        <Card>
          <CardContent className="px-4 py-3 text-sm">
            <div className="mb-1 flex items-center gap-2">
              <span className="font-medium">Opted-in stakeholders</span>
              <Badge variant="outline">{optins.length}</Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {optins.length > 0
                ? optins.map((u) => uname(u, names)).join(", ")
                : "No one has opted in yet. Anyone can opt in from the app’s Slack Home tab."}
            </p>
            <p className="mt-2 text-xs text-muted-foreground">
              Everyone here — plus the <span className="font-medium">Stakeholders</span> team above — is
              auto-invited to every new incident channel.
            </p>
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
