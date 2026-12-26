/// <reference types="@cloudflare/workers-types" />

// Monotonic incident-number allocator. A single Durable Object instance
// (addressed by a fixed name, see nextIncidentNumber) is the one serialization
// point for the global incident sequence, so two concurrent declares can never
// receive the same number. See docs/ARCHITECTURE.md §2.

import { compareKey } from "./incidents/visibleText";

const KEY = "n";
// Recently declared titles (normalized) -> the number they got and when.
const RECENT_KEY = "recent";
/** How long a second declare with the same title is folded into the first. */
export const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60_000;

type RecentTitles = Record<string, { n: number; at: number }>;

interface TitleClaim {
  key?: string;
  windowMs?: number;
  /** Mint a fresh number even if the key was claimed recently (the earlier one is resolved). */
  force?: boolean;
  /**
   * Mint a fresh number only if the key still points at this number (it turned
   * out to be resolved). If someone else already re-declared the title, the key
   * points at their number and that is handed back as a duplicate (#679).
   */
  replace?: number;
  /** Test seam for the clock. */
  now?: number;
}

export interface ClaimResult {
  value: number;
  /** True when `value` is the number an earlier declare with the same title got. */
  duplicate?: boolean;
  /** When that earlier declare claimed it (epoch ms). */
  at?: number;
}

/** Drop entries older than an hour so the map stays small. */
function pruneRecent(recent: RecentTitles, now: number): RecentTitles {
  const out: RecentTitles = {};
  for (const [k, v] of Object.entries(recent)) if (now - v.at < 60 * 60_000) out[k] = v;
  return out;
}

/**
 * The dedupe key for a declare: the title lowercased with whitespace collapsed
 * and trailing punctuation dropped, so "Checkout down" and "checkout  down!"
 * count as the same incident.
 */
export function titleKey(name: string): string {
  // Zero-width characters inside the title don't make it a different one (#515).
  return compareKey(name)
    .toLowerCase()
    .replace(/\s+/g, " ").trim().replace(/[\s.!?…]+$/u, "");
}

/**
 * A single-instance Durable Object holding one monotonically increasing
 * counter. `next()` is serialized by the DO's single-threaded execution model
 * plus blockConcurrencyWhile, so concurrent callers are handed distinct,
 * strictly increasing integers (1, 2, 3, …).
 */
export class IncidentCounter implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    let claim: TitleClaim | undefined;
    if (request.method === "POST") {
      try {
        claim = (await request.json()) as TitleClaim;
      } catch {
        claim = undefined;
      }
    }
    const out = claim?.key ? await this.claim(claim) : { value: await this.next() };
    return new Response(JSON.stringify(out), {
      headers: { "content-type": "application/json" },
    });
  }

  /**
   * Mint a number for a declare carrying a dedupe key (its normalized title),
   * unless the same key was claimed within the window: then hand back that
   * earlier number instead. Check and record happen under one lock, so two
   * people declaring the same title at the same moment can't both mint (#147).
   */
  private async claim(claim: TitleClaim): Promise<ClaimResult> {
    let out: ClaimResult = { value: 0 };
    await this.state.blockConcurrencyWhile(async () => {
      const now = claim.now ?? Date.now();
      const windowMs = claim.windowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
      const recent = pruneRecent((await this.state.storage.get<RecentTitles>(RECENT_KEY)) ?? {}, now);
      const prior = recent[claim.key!];
      const replaced = claim.replace !== undefined && prior?.n === claim.replace;
      if (!claim.force && prior && now - prior.at < windowMs && !replaced) {
        out = { value: prior.n, duplicate: true, at: prior.at };
        return;
      }
      const value = ((await this.state.storage.get<number>(KEY)) ?? 0) + 1;
      await this.state.storage.put(KEY, value);
      recent[claim.key!] = { n: value, at: now };
      await this.state.storage.put(RECENT_KEY, recent);
      out = { value };
    });
    return out;
  }

  /** Atomically increment and return the next number, starting at 1. */
  private async next(): Promise<number> {
    let value = 0;
    await this.state.blockConcurrencyWhile(async () => {
      const current = (await this.state.storage.get<number>(KEY)) ?? 0;
      value = current + 1;
      await this.state.storage.put(KEY, value);
    });
    return value;
  }
}

// The counter is a singleton: every incident draws from the SAME instance, so
// it is always addressed by this fixed name.
const COUNTER_NAME = "incident-counter";

/**
 * Draw the next incident number from the counter DO. Injectable in tests via
 * __setNextIncidentNumber so the fake harness can produce deterministic ids
 * without a live DO round-trip.
 */
export async function nextIncidentNumber(
  ns: DurableObjectNamespace,
): Promise<number> {
  if (override) return override();
  const stub = ns.get(ns.idFromName(COUNTER_NAME));
  const res = await stub.fetch("https://do/next");
  const { value } = (await res.json()) as { value: number };
  return value;
}

/**
 * Draw a number for a declare titled `name`, folding a repeat of a recent
 * title into the earlier incident (see IncidentCounter.claim).
 */
export async function claimIncidentNumber(
  ns: DurableObjectNamespace,
  name: string,
  opts: { force?: boolean; replace?: number; windowMs?: number } = {},
): Promise<ClaimResult> {
  const key = titleKey(name);
  if (!key) return { value: await nextIncidentNumber(ns) };
  if (override) {
    // Fake harness: keep the same semantics in module memory.
    const now = Date.now();
    const prior = overrideRecent.get(key);
    const replaced = opts.replace !== undefined && prior?.n === opts.replace;
    if (!opts.force && prior && now - prior.at < (opts.windowMs ?? DEFAULT_DEDUPE_WINDOW_MS) && !replaced) {
      return { value: prior.n, duplicate: true, at: prior.at };
    }
    const value = override();
    overrideRecent.set(key, { n: value, at: now });
    return { value };
  }
  const stub = ns.get(ns.idFromName(COUNTER_NAME));
  const res = await stub.fetch("https://do/next", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, force: opts.force, replace: opts.replace, windowMs: opts.windowMs }),
  });
  return (await res.json()) as ClaimResult;
}

/** Format an incident number as its public id, e.g. 42 -> "INC-42". */
export function formatIncidentId(n: number): string {
  return `INC-${n}`;
}

// --- test seam ---
let override: (() => number) | undefined;
const overrideRecent = new Map<string, { n: number; at: number }>();
export function __setNextIncidentNumber(fn: (() => number) | undefined): void {
  override = fn;
  overrideRecent.clear();
}
