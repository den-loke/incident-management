import { describe, expect, it } from "vitest";
import { startLoad } from "../web/src/lib/load";

/** A load whose answer the test sends when it likes. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise<void>((r) => queueMicrotask(() => queueMicrotask(r)));

describe("startLoad (#742)", () => {
  it("ignores a late answer for an earlier choice", async () => {
    const shown: string[] = [];
    const all = deferred<string>();
    const week = deferred<string>();
    const cancelAll = startLoad(() => all.promise, (d) => shown.push(d), (m) => shown.push(`error ${m}`));
    cancelAll(); // the choice changed
    startLoad(() => week.promise, (d) => shown.push(d), (m) => shown.push(`error ${m}`));

    week.resolve("7d");
    await settle();
    all.resolve("all");
    await settle();
    expect(shown).toEqual(["7d"]);
  });

  it("ignores a late failure for an earlier choice", async () => {
    const shown: string[] = [];
    const all = deferred<string>();
    startLoad(() => all.promise, (d) => shown.push(d), (m) => shown.push(`error ${m}`))();
    all.reject(new Error("HTTP 500"));
    await settle();
    expect(shown).toEqual([]);
  });

  it("reports the message of a load that fails while still wanted", async () => {
    const shown: string[] = [];
    const load = deferred<string>();
    startLoad(() => load.promise, (d) => shown.push(d), (m) => shown.push(`error ${m}`));
    load.reject(new Error("HTTP 500"));
    await settle();
    expect(shown).toEqual(["error HTTP 500"]);
  });
});
