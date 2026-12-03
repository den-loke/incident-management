import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { scaledDurationMs } from "../src/timeScale";

describe("test-only duration scaling", () => {
  it("keeps shared test bindings unscaled while enabling the practice API environment", () => {
    expect(env.DEPLOYMENT_ENV).toBe("test");
    expect(env.TIME_SCALE).toBe("");
    expect(scaledDurationMs(env, 900_000)).toBe(900_000);
  });

  it.each(["1", "2", "2.5", "60"])("divides durations by %s in test", (scale) => {
    expect(scaledDurationMs({ DEPLOYMENT_ENV: "test", TIME_SCALE: scale }, 900_000))
      .toBe(900_000 / Number(scale));
  });

  it.each([undefined, "", " ", "nope", "NaN", "Infinity", "-Infinity", "0", "-1", "0.5"])(
    "defaults to real time for invalid/missing scale %s", (scale) => {
      expect(scaledDurationMs({ DEPLOYMENT_ENV: "test", TIME_SCALE: scale }, 900_000)).toBe(900_000);
    },
  );

  it.each([undefined, "", "production", "staging", "unknown", "TEST", "test "])(
    "ignores TIME_SCALE=60 outside explicit test environment (%s)", (deployment) => {
      expect(scaledDurationMs({ DEPLOYMENT_ENV: deployment, TIME_SCALE: "60" }, 900_000)).toBe(900_000);
    },
  );
});
