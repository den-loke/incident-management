import { fmt } from "@/lib/format";
import { EmptyState, Hint } from "@/components/ui/page";
import { Link } from "@/lib/router";
import { useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form";

type Agent = { id: string; agent_name: string; created_by: string; created_at: string };
type ListResponse = { agents: Agent[]; user_names: Record<string, string>; can_manage: boolean };

/** MCP agent tokens: list for everyone, create/revoke for Engineering. */
export function McpAgentSettings() {
  const [data, setData] = useState<ListResponse>({ agents: [], user_names: {}, can_manage: false });
  const [name, setName] = useState("");
  const [newToken, setNewToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    const response = await fetch("/api/mcp-agents");
    if (!response.ok) throw new Error("Could not load agent tokens");
    setData((await response.json()) as ListResponse);
  }
  useEffect(() => { void load().catch((e) => setError(String(e.message ?? e))); }, []);

  async function create(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setNewToken("");
    try {
      const response = await fetch("/api/mcp-agents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent_name: name }) });
      const result = (await response.json()) as { error?: string; token?: string };
      if (!response.ok || !result.token) throw new Error(result.error ?? "Could not create token");
      setNewToken(result.token); setName(""); await load();
    } catch (e) { setError(String((e as Error).message ?? e)); }
    finally { setBusy(false); }
  }

  async function revoke(agent: Agent) {
    if (!window.confirm(`Revoke the token for ${agent.agent_name}? This takes effect immediately.`)) return;
    setError("");
    try {
      const response = await fetch(`/api/mcp-agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Could not revoke token");
      await load();
    } catch (e) { setError(String((e as Error).message ?? e)); }
  }

  const who = (id: string) => data.user_names[id] ?? id;

  return (
    <section className="space-y-5">
      <Hint>
        Each MCP agent gets its own token. Tokens are stored as hashes and shown once. Only Engineering team members can
        create or revoke them, and a token stops working as soon as the person who created it leaves the Engineering team.
      </Hint>
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      {newToken && (
        <Card>
          <CardContent className="p-4">
            <p className="mb-2 text-sm font-medium">Copy this token now. It won't be shown again.</p>
            <code className="block break-all rounded-md bg-muted px-3 py-2 text-sm">{newToken}</code>
            <Button variant="ghost" size="sm" className="mt-3" onClick={() => setNewToken("")}>Dismiss</Button>
          </CardContent>
        </Card>
      )}
      {data.can_manage ? (
        <form className="flex flex-wrap gap-2" onSubmit={create}>
          <label className="sr-only" htmlFor="agent-name">Agent name</label>
          <Input id="agent-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Agent name, e.g. Claude on my laptop" className="max-w-sm" />
          <Button type="submit" disabled={busy}>{busy ? "…" : "Create token"}</Button>
        </form>
      ) : (
        <p className="text-sm text-muted-foreground">
          You’re not in the Engineering team, so you can’t create tokens. Someone can add you on the{" "}
          <Link to="/teams" className="font-medium text-foreground underline underline-offset-4">Teams page</Link>.
        </p>
      )}
      <Card>
        <CardContent className="p-0">
          {data.agents.length === 0 ? (
            <EmptyState title="No agent tokens yet">
              {data.can_manage
                ? "Name the agent above (e.g. “Claude on Dennis’s laptop”) and create a token. Paste it into the agent’s MCP settings as a Bearer token."
                : "Someone in the Engineering team can create one."}
            </EmptyState>
          ) : (
            data.agents.map((agent, i) => (
              <div key={agent.id}>
                {i > 0 && <Separator />}
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{agent.agent_name}</p>
                    <p className="text-xs text-muted-foreground">Created by {who(agent.created_by)} · {fmt(agent.created_at)}</p>
                  </div>
                  {data.can_manage && <Button variant="ghost" size="sm" onClick={() => void revoke(agent)}>Revoke</Button>}
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </section>
  );
}
