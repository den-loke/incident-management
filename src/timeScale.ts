import type { Env } from "./env";

type TimerEnv = Pick<Env, "DEPLOYMENT_ENV" | "TIME_SCALE">;

/** Only the explicitly configured test deployment may compress response timers. */
export function scaledDurationMs(env: TimerEnv, durationMs: number): number {
  if (env.DEPLOYMENT_ENV !== "test") return durationMs;
  const scale = Number(env.TIME_SCALE);
  return durationMs / (Number.isFinite(scale) && scale >= 1 ? scale : 1);
}
