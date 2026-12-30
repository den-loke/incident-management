/**
 * Start a load and hand its outcome to `onData` or `onError`, unless it has been
 * cancelled first. Return the result from a useEffect, so a load for an earlier
 * choice can't overwrite the current one when it answers late (#742).
 */
export function startLoad<T>(fetch: () => Promise<T>, onData: (data: T) => void, onError: (message: string) => void): () => void {
  let cancelled = false;
  fetch().then(
    (data) => {
      if (!cancelled) onData(data);
    },
    (e: unknown) => {
      if (!cancelled) onError(e instanceof Error ? e.message : String(e));
    },
  );
  return () => {
    cancelled = true;
  };
}
