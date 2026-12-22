import { useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/form";
import { EmptyState, Field, Section } from "@/components/ui/page";
import { PersonPicker } from "@/components/PersonPicker";
import { Link } from "@/lib/router";
import * as api from "@/lib/api";
import { ListRow } from "@/components/ui/list-row";
import type { OncallResponder } from "@/types";

function rotationLength(days: number): string {
  if (days === 7) return "one week";
  if (days === 14) return "two weeks";
  return `${days} day${days === 1 ? "" : "s"}`;
}

/**
 * Engineering on-call rotation editor. The order here IS the rotation order
 * (drives shift generation). Add people by name (workspace directory), add the
 * whole Engineering team at once, reorder, pause, or remove. Changes regenerate
 * future shifts server-side.
 */
export function RosterEditor({
  responders,
  names,
  onChange,
  rotation,
  engineeringMembers,
}: {
  responders: OncallResponder[];
  names?: Record<string, string>;
  onChange: () => void;
  rotation?: { days: number; tz: string; changeover: string };
  /** Engineering team members (Teams page), or null while unknown. */
  engineeringMembers: string[] | null;
}) {
  const [person, setPerson] = useState<string | null>(null);
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await fn();
      onChange();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  function move(idx: number, dir: -1 | 1) {
    const ids = responders.map((r) => r.id);
    const j = idx + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    run(() => api.reorderResponders(ids));
  }

  const nameOf = (r: OncallResponder) => names?.[r.id] ?? r.name ?? r.id;
  const onRoster = new Set(responders.map((r) => r.id));
  const activeCount = responders.filter((r) => r.active).length;
  const engToAdd = engineeringMembers?.filter((id) => !onRoster.has(id)) ?? [];

  const shape = rotation
    ? `Each person is on call for ${rotationLength(rotation.days)}, in this order. Hand-over is ${rotation.changeover} (${rotation.tz}).`
    : "Each person is on call in turn, in this order.";

  return (
    <Section title="Rotation" description={`${shape} Use the arrows to change the order.`}>
      <Card>
        <CardContent className="p-0">
          {responders.length === 0 ? (
            <EmptyState title="Nobody is on the rotation yet">
              Add the first person below. Until someone is added, alerts go only to the incident or fallback channel.
            </EmptyState>
          ) : (
            responders.map((r, i) => (
              <div key={r.id}>
                {i > 0 && <Separator />}
                <ListRow
                  className="py-3"
                  leading={<span className="block w-5 text-right text-xs tabular-nums text-muted-foreground">{i + 1}</span>}
                  title={nameOf(r)}
                  titleExtra={!r.active ? <Badge variant="secondary">Paused</Badge> : null}
                  meta={r.phone ? `Slack + SMS/voice to ${r.phone}` : "Paged in Slack only"}
                  aside={
                  <div className="flex flex-wrap items-center gap-1">
                    <Button variant="ghost" size="sm" disabled={busy || i === 0} onClick={() => move(i, -1)} aria-label="Move up">
                      <ArrowUp className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy || i === responders.length - 1}
                      onClick={() => move(i, 1)}
                      aria-label="Move down"
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy || (!!r.active && activeCount <= 1)}
                      title={
                        r.active
                          ? activeCount <= 1
                            ? "The rotation needs at least one active person"
                            : "Skip this person in the rotation without removing them"
                          : "Put this person back in the rotation"
                      }
                      onClick={() => run(() => api.updateResponder(r.id, { active: !r.active }))}
                    >
                      {r.active ? "Pause" : "Resume"}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy || responders.length === 1}
                      title={responders.length === 1 ? "The rotation needs at least one person" : undefined}
                      onClick={() => run(() => api.removeResponder(r.id))}
                    >
                      Remove
                    </Button>
                  </div>
                  }
                />
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardContent className="space-y-4 p-5">
          <div>
            <h3 className="text-sm font-semibold">Add someone to the rotation</h3>
            <p className="mt-0.5 text-sm text-muted-foreground">New people join at the end of the order.</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-[1fr_14rem_auto] sm:items-start">
            <Field label="Person" hint="Anyone in the Slack workspace. Their name comes from Slack.">
              <PersonPicker value={person} onChange={setPerson} exclude={[...onRoster]} />
            </Field>
            <Field label="Mobile (optional)" hint="For SMS and voice escalation, e.g. +61412345678.">
              <Input placeholder="+61…" value={phone} onChange={(e) => setPhone(e.target.value.trim())} />
            </Field>
            <Button
              className="sm:mt-7"
              disabled={busy || !person}
              onClick={() =>
                run(async () => {
                  await api.addResponder(person!, phone || undefined);
                  setPerson(null);
                  setPhone("");
                })
              }
            >
              Add to rotation
            </Button>
          </div>
          <Separator />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="max-w-xl text-sm text-muted-foreground">
              {engineeringMembers === null
                ? "Or add everyone in the Engineering team at once."
                : engineeringMembers.length === 0
                  ? (
                    <>
                      Or add the whole Engineering team at once. The team is empty right now, so add people on the{" "}
                      <Link to="/teams" className="font-medium text-foreground underline underline-offset-4">Teams page</Link> first.
                    </>
                  )
                  : engToAdd.length === 0
                    ? "Everyone in the Engineering team is already on the rotation."
                    : `Or add the ${engToAdd.length} Engineering team member${engToAdd.length === 1 ? "" : "s"} who ${engToAdd.length === 1 ? "isn’t" : "aren’t"} on the rotation yet. Nobody is removed.`}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={busy || (engineeringMembers !== null && engToAdd.length === 0)}
              onClick={() =>
                run(async () => {
                  const { added } = await api.syncRosterFromEngineering();
                  setNotice(added.length === 0 ? "Nobody new to add." : `Added ${added.length} from Engineering.`);
                })
              }
            >
              Add Engineering team
            </Button>
          </div>
          {notice && <p className="text-sm text-muted-foreground">{notice}</p>}
          {err && <p className="text-sm text-bad">Couldn’t save: {friendly(err)}</p>}
        </CardContent>
      </Card>
    </Section>
  );
}

function friendly(code: string): string {
  switch (code) {
    case "invalid_user_id":
      return "that doesn’t look like a Slack user ID (they start with U).";
    case "min_one":
    case "last_responder":
      return "the rotation needs at least one person.";
    case "engineering_group_unconfigured":
      return "the Engineering team has no members yet. Add them on the Teams page.";
    default:
      return code;
  }
}
