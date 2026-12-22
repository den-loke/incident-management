import { describe, expect, it } from "vitest";
import { deriveDurationsSeconds, realIdentifiedAt } from "../src/incidents/durations";
import { realIdentifiedAt as webRealIdentifiedAt } from "../web/src/lib/format";
import type { Incident } from "../src/status/types";

// #527: identified_at is stamped on the first move to identified *or beyond*,
// so a jump straight from investigating to resolved stamps identified_at ==
// resolved_at. Per-incident views must not show that as an identification.

const base = {
  created_at: "2026-12-20T10:00:00.000Z",
} as const;

function inc(identified_at: string | null, resolved_at: string | null): Incident {
  return { ...base, identified_at, resolved_at } as unknown as Incident;
}

describe("realIdentifiedAt (#527)", () => {
  for (const [name, fn] of [
    ["server", realIdentifiedAt],
    ["web", webRealIdentifiedAt],
  ] as const) {
    it(`${name}: ignores identified_at stamped only by the resolve`, () => {
      expect(fn(inc("2026-12-20T11:00:00.000Z", "2026-12-20T11:00:00.000Z"))).toBeNull();
      // Same instant in a different ISO spelling still counts as the resolve.
      expect(fn(inc("2026-12-20T11:00:00Z", "2026-12-20T11:00:00.000Z"))).toBeNull();
    });
    it(`${name}: keeps a real identification`, () => {
      expect(fn(inc("2026-12-20T10:30:00.000Z", "2026-12-20T11:00:00.000Z"))).toBe(
        "2026-12-20T10:30:00.000Z",
      );
      expect(fn(inc("2026-12-20T10:30:00.000Z", null))).toBe("2026-12-20T10:30:00.000Z");
    });
    it(`${name}: null when never identified`, () => {
      expect(fn(inc(null, null))).toBeNull();
      expect(fn(inc(null, "2026-12-20T11:00:00.000Z"))).toBeNull();
    });
  }
});

describe("deriveDurationsSeconds (#527)", () => {
  it("reports no time to identify for an incident resolved straight from investigating", () => {
    const d = deriveDurationsSeconds(inc("2026-12-20T11:00:00.000Z", "2026-12-20T11:00:00.000Z"));
    expect(d.time_to_identify_seconds).toBeNull();
    expect(d.time_to_resolve_seconds).toBe(3600);
    expect(d.total_seconds).toBe(3600);
  });
  it("keeps time to identify when the incident was really identified", () => {
    const d = deriveDurationsSeconds(inc("2026-12-20T10:30:00.000Z", "2026-12-20T11:00:00.000Z"));
    expect(d.time_to_identify_seconds).toBe(1800);
    expect(d.time_to_resolve_seconds).toBe(3600);
  });
});
