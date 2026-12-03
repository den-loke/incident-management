import type { Db, StatusSink } from "./sink";
import type {
  Component,
  ComponentStatus,
  Incident,
  IncidentStatus,
  IncidentUpdate,
  OpenIncidentInput,
} from "./types";

/**
 * Mirror sink to statuspage.io (see docs/ARCHITECTURE.md §6).
 *
 * It is never part of the automatic fan-out: customer-facing updates only go
 * out after a human 👍 (NORTH_STAR invariant 6), so the gate in
 * `statuspageGate.ts` is its only caller.
 *
 *  - Auth header is literally `Authorization: OAuth <STATUSPAGE_API_KEY>`.
 *  - Rate limit is 1 request/second; a breach returns 420/429. Requests are
 *    serialized and backed off INSIDE this sink so nothing else has to know.
 *  - Our incident id maps to the Statuspage incident id through
 *    `incident_external_links` (provider 'statuspage').
 */
export const STATUSPAGE_API = "https://api.statuspage.io/v1";
const RETRY_STATUSES = new Set([420, 429, 502, 503, 504]);

export interface StatuspageOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
  /** Retries after the first attempt on a rate-limit / transient response. */
  retries?: number;
}

interface SpIncident {
  id: string;
  name: string;
  status: IncidentStatus;
  shortlink?: string;
  created_at: string;
  resolved_at?: string | null;
}

export class StatuspageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class StatuspageSink implements StatusSink {
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private readonly retries: number;
  // Serializes every request this sink makes (1 req/s budget).
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly apiKey: string,
    private readonly pageId: string,
    private readonly db: Db,
    opts: StatuspageOptions = {},
  ) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.baseUrl = (opts.baseUrl ?? STATUSPAGE_API).replace(/\/$/, "");
    this.retries = opts.retries ?? 3;
  }

  private request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const run = async (): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        const res = await this.fetchFn(`${this.baseUrl}/pages/${this.pageId}${path}`, {
          method,
          headers: {
            authorization: `OAuth ${this.apiKey}`,
            "content-type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (res.ok) return (await res.json()) as T;
        const text = await res.text().catch(() => "");
        if (RETRY_STATUSES.has(res.status) && attempt < this.retries) {
          await this.sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new StatuspageError(res.status, `Statuspage ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The Statuspage incident id linked to one of ours, if any. */
  async linkedId(incidentId: string): Promise<string | null> {
    const row = await this.db.get<{ external_key: string }>(
      "SELECT external_key FROM incident_external_links WHERE incident_id = ? AND provider = 'statuspage' ORDER BY created_at LIMIT 1",
      [incidentId],
    );
    return row?.external_key ?? null;
  }

  private async link(incidentId: string, sp: SpIncident, createdBy: string): Promise<void> {
    await this.db.run(
      `INSERT OR IGNORE INTO incident_external_links (id, incident_id, provider, external_key, url, created_by, created_at)
         VALUES (?, ?, 'statuspage', ?, ?, ?, ?)`,
      [
        `xl_${crypto.randomUUID()}`,
        incidentId,
        sp.id,
        sp.shortlink ?? `https://manage.statuspage.io/pages/${this.pageId}/incidents/${sp.id}`,
        createdBy,
        new Date().toISOString(),
      ],
    );
  }

  private toIncident(id: string, sp: SpIncident): Incident {
    return {
      id,
      name: sp.name,
      status: sp.status,
      created_at: sp.created_at,
      resolved_at: sp.resolved_at ?? null,
    } as Incident;
  }

  async openIncident(input: OpenIncidentInput, createdBy = "system"): Promise<Incident> {
    const sp = await this.request<SpIncident>("POST", "/incidents", {
      incident: { name: input.name, status: input.status ?? "investigating", body: input.body ?? "" },
    });
    await this.link(input.id ?? sp.id, sp, createdBy);
    return this.toIncident(input.id ?? sp.id, sp);
  }

  /**
   * Post an update to the linked Statuspage incident, creating (and linking) it
   * on the first update. `name` is only needed for that first create.
   */
  async appendIncidentUpdate(
    incidentId: string,
    body: string,
    status: IncidentStatus,
    name?: string,
    createdBy = "system",
  ): Promise<IncidentUpdate> {
    const at = new Date().toISOString();
    const spId = await this.linkedId(incidentId);
    if (!spId) {
      const row = name
        ? { name }
        : await this.db.get<{ name: string }>("SELECT name FROM incidents WHERE id = ?", [incidentId]);
      await this.openIncident({ id: incidentId, name: row?.name ?? incidentId, status, body }, createdBy);
    } else {
      await this.request<SpIncident>("PATCH", `/incidents/${spId}`, { incident: { status, body } });
    }
    return { id: `sp_${incidentId}_${at}`, incident_id: incidentId, body, status, created_at: at } as IncidentUpdate;
  }

  async setComponentStatus(componentId: string, status: ComponentStatus): Promise<void> {
    await this.request("PATCH", `/components/${componentId}`, { component: { status } });
  }

  async getIncident(incidentId: string): Promise<Incident | null> {
    const spId = await this.linkedId(incidentId);
    if (!spId) return null;
    return this.toIncident(incidentId, await this.request<SpIncident>("GET", `/incidents/${spId}`));
  }

  async listComponents(): Promise<Component[]> {
    return this.request<Component[]>("GET", "/components");
  }
}
