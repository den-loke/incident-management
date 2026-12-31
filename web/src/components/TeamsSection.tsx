import { useCallback, useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PersonPicker } from "@/components/PersonPicker";
import { EmptyState, Hint, Section } from "@/components/ui/page";
import * as api from "@/lib/api";
import type { DrillTeam, Team } from "@/types";
import { Input } from "@/components/ui/form";
import { uname } from "@/lib/utils";

/**
 * Add/remove controls for a team on the app-managed fallback list (no usable
 * Slack group). Hidden while a Slack group manages the team.
 */
function AppMemberEditor({ t, names, onChanged }: { t: Team; names?: Record<string, string>; onChanged: () => void }) {
  const [newId, setNewId] = useState<string | null>(null);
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
    <div className="mt-3 space-y-3">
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
              {names?.[m] ?? m} <span aria-hidden className="text-muted-foreground">×</span>
            </Button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-start gap-2">
        <div className="w-full max-w-sm">
          <PersonPicker value={newId} onChange={setNewId} exclude={t.members} placeholder={`Add someone to ${t.label}…`} />
        </div>
        <Button
          disabled={busy || !newId}
          onClick={() =>
            run(async () => {
              await api.addTeamMember(t.key, newId!);
              setNewId(null);
            })
          }
        >
          Add
        </Button>
      </div>
      {err && <p className="text-sm text-bad">Couldn’t save: {err}</p>}
    </div>
  );
}

const TEAM_PURPOSE: Record<string, string> = {
  engineering: "Can be on call, claim incident lead roles, and fix things. Use “Add Engineering team” on the On-call page to put them on the rotation.",
  support: "Customer-facing. Confirms a fix from the customer’s side before an incident is resolved.",
  stakeholders: "Kept in the loop. Invited to every new incident channel, but not paged.",
};

function TeamRow({ t, names, onChanged }: { t: Team; names?: Record<string, string>; onChanged: () => void }) {
  const appManaged = t.source === "app";
  return (
    <div className="px-5 py-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-base font-semibold">{t.label}</span>
        <Badge variant="secondary">
          {t.members.length} member{t.members.length === 1 ? "" : "s"}
        </Badge>
        {!appManaged && <Badge variant="outline">Managed in Slack</Badge>}
      </div>
      <p className="mt-1 text-sm text-muted-foreground">{TEAM_PURPOSE[t.key]}</p>
      {appManaged ? (
        <>
          {t.key === "stakeholders" && (
            <p className="mt-1 text-xs text-muted-foreground">Same list as the opt-ins people make from the app’s Slack Home tab.</p>
          )}
          <AppMemberEditor t={t} names={names} onChanged={onChanged} />
        </>
      ) : (
        <p className="mt-2 text-sm">
          {t.members.length > 0
            ? t.members.map((m) => names?.[m] ?? m).join(", ")
            : "The linked Slack group has no members (or couldn’t be read). Add people to the group in Slack."}
        </p>
      )}
    </div>
  );
}

const DRILL_PURPOSE: Record<string, string> = {
  engineering:
    "Paged during drills, taking turns in this order. Add a mobile number so a drill can text and ring them, including at night.",
  support: "Plays Customer Support in drills.",
  stakeholders: "Invited to every drill’s channel to watch, in place of the real stakeholders.",
};

/** One drill team: members in order, with a phone number for the people who get paged. */
function DrillTeamRow({
  t,
  names,
  nextPage,
  onChanged,
}: {
  t: DrillTeam;
  names?: Record<string, string>;
  nextPage?: string | null;
  onChanged: () => void;
}) {
  const [newId, setNewId] = useState<string | null>(null);
  const [phones, setPhones] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const paged = t.key === "engineering";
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
    <div className="px-5 py-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-base font-semibold">{t.label}</span>
        <Badge variant="secondary">
          {t.members.length} member{t.members.length === 1 ? "" : "s"}
        </Badge>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">{DRILL_PURPOSE[t.key]}</p>
      <div className="mt-3 space-y-2">
        {t.members.map((m) => {
          const saved = t.phones[m] ?? "";
          const draft = phones[m] ?? saved;
          return (
            <div key={m} className="flex flex-wrap items-center gap-2">
              <span className="min-w-40 font-medium">{uname(m, names)}</span>
              {paged && nextPage === m && <Badge variant="outline">Next drill page</Badge>}
              {paged && (
                <>
                  <Input
                    className="w-44"
                    aria-label={`Mobile number for ${uname(m, names)}`}
                    placeholder="+61412345678"
                    value={draft}
                    disabled={busy}
                    onChange={(e) => setPhones({ ...phones, [m]: e.target.value })}
                  />
                  {draft.trim() !== saved && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await api.setDrillTeamMember(t.key, m, draft.trim() || null);
                          setPhones(({ [m]: _gone, ...rest }) => rest);
                        })
                      }
                    >
                      Save number
                    </Button>
                  )}
                </>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-label={`Remove ${uname(m, names)} from ${t.label}`}
                onClick={() => run(() => api.removeDrillTeamMember(t.key, m))}
              >
                Remove
              </Button>
            </div>
          );
        })}
        <div className="flex flex-wrap items-start gap-2">
          <div className="w-full max-w-sm">
            <PersonPicker value={newId} onChange={setNewId} exclude={t.members} placeholder={`Add someone to ${t.label}…`} />
          </div>
          <Button
            disabled={busy || !newId}
            onClick={() =>
              run(async () => {
                await api.setDrillTeamMember(t.key, newId!);
                setNewId(null);
              })
            }
          >
            Add
          </Button>
        </div>
        {err && <p className="text-sm text-bad">Couldn’t save: {err}</p>}
      </div>
    </div>
  );
}

export function TeamsSection() {
  const [drillTeams, setDrillTeams] = useState<DrillTeam[]>([]);
  const [drillNext, setDrillNext] = useState<string | null>(null);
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
        setDrillTeams(r.drill_teams ?? []);
        setDrillNext(r.drill_next_page ?? null);
        setNames(r.user_names ?? {});
        setErr(null);
      })
      .catch((e) => setErr(String((e as Error).message)))
      .finally(() => setLoaded(true));
  }, []);

  useEffect(load, [load]);

  if (!loaded) return null;
  // First load failed: say so and offer a retry instead of a blank page.
  if (err && teams.length === 0 && drillTeams.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm" role="alert">
        <span className="text-bad">Couldn’t load teams: {err}</span>
        <Button variant="outline" size="sm" onClick={load}>
          Try again
        </Button>
      </div>
    );
  }

  const anyApp = teams.some((t) => t.source === "app");

  return (
    <>
      {err && (
        <div className="mb-4 flex flex-wrap items-center gap-3 text-sm" role="alert">
          <span className="text-bad">Couldn’t refresh teams (showing the last list): {err}</span>
          <Button variant="outline" size="sm" onClick={load}>
            Try again
          </Button>
        </div>
      )}
      {anyApp && (
        <Hint className="mb-8">
          Teams are normally Slack user groups, but Slack’s free plan turns user groups off. Until a group is linked,
          you manage members right here. Changes apply straight away, no setup needed.
        </Hint>
      )}
      <Section title="Response teams" description="Who can do what during an incident.">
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
      </Section>

      {teams.find((t) => t.key === "stakeholders")?.source !== "app" && (
      <Section
        title="Stakeholder opt-ins"
        description="People who asked to follow incidents from the app’s Home tab in Slack. They’re invited to every new incident channel, along with the Stakeholders team."
      >
        <Card>
          <CardContent className="p-0">
            {optins.length > 0 ? (
              <p className="px-5 py-4 text-sm">{optins.map((u) => uname(u, names)).join(", ")}</p>
            ) : (
              <EmptyState title="No one has opted in yet">
                In Slack, open the Incident app, go to its Home tab and choose to follow incidents.
              </EmptyState>
            )}
          </CardContent>
        </Card>
      </Section>
      )}
      {drillTeams.length > 0 && (
        <Section
          title="Drill teams"
          description="Who takes part in drills. A drill only ever invites and pages these people, never the response teams above, so add people who have agreed to be part of practice runs."
        >
          <Card>
            <CardContent className="p-0">
              {drillTeams.map((t, i) => (
                <div key={t.key}>
                  {i > 0 && <Separator />}
                  <DrillTeamRow t={t} names={names} nextPage={drillNext} onChanged={load} />
                </div>
              ))}
            </CardContent>
          </Card>
        </Section>
      )}
    </>
  );
}
