import type { Db, StatusSink } from "./sink";
import { InternalStatusSink } from "./internalSink";
import { MultiSink } from "./multiSink";

export interface StatusSinkEnv {
  STATUSPAGE_API_KEY?: string;
  STATUSPAGE_PAGE_ID?: string;
}

/**
 * The engine's sink: the internal D1 sink (source of truth). Statuspage is NOT
 * in the automatic fan-out: customer-facing updates need a human 👍 first
 * (NORTH_STAR invariant 6), so they go through statuspageGate.ts instead.
 * See docs/ARCHITECTURE.md §6.
 */
export function buildStatusSink(db: Db, _env: StatusSinkEnv): StatusSink {
  return new MultiSink([new InternalStatusSink(db)]);
}

export * from "./types";
export * from "./sink";
export { InternalStatusSink } from "./internalSink";
export { MultiSink } from "./multiSink";
export { StatuspageSink } from "./statuspageSink";
export { D1Db } from "./d1";
