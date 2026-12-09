import { describe, expect, it } from "vitest";
import { createLatestSearchRunner } from "../../src/renderer/src/lib/process-search";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createLatestSearchRunner (search-all latest wins)", () => {
  it("a single run reports its value", async () => {
    const runner = createLatestSearchRunner();
    const d = deferred<string>();
    const pending = runner.run(() => d.promise);
    d.resolve("rows");
    await expect(pending).resolves.toEqual({ stale: false, value: "rows" });
  });

  it("older responses are stale when a newer search supersedes them", async () => {
    const runner = createLatestSearchRunner();
    const first = deferred<string>();
    const second = deferred<string>();
    const firstRun = runner.run(() => first.promise);
    const secondRun = runner.run(() => second.promise);

    // Newer resolves first, then the older one — older must not win.
    second.resolve("sshd-rows");
    await expect(secondRun).resolves.toEqual({
      stale: false,
      value: "sshd-rows",
    });
    first.resolve("zz-rows");
    await expect(firstRun).resolves.toEqual({ stale: true });
  });

  it("typing quickly (no-match then match) keeps only the match", async () => {
    const runner = createLatestSearchRunner();
    const noMatch = deferred<string[]>();
    const match = deferred<string[]>();
    const runNoMatch = runner.run(() => noMatch.promise);
    const runMatch = runner.run(() => match.promise);

    noMatch.resolve([]);
    await expect(runNoMatch).resolves.toEqual({ stale: true });
    match.resolve(["sleep 4242"]);
    await expect(runMatch).resolves.toEqual({
      stale: false,
      value: ["sleep 4242"],
    });
  });

  it("invalidate() marks in-flight runs stale and swallows their errors", async () => {
    const runner = createLatestSearchRunner();
    const d = deferred<string>();
    const pending = runner.run(() => d.promise);
    runner.invalidate();
    d.reject(new Error("boom"));
    await expect(pending).resolves.toEqual({ stale: true });
  });

  it("errors from the latest run propagate", async () => {
    const runner = createLatestSearchRunner();
    const d = deferred<string>();
    const pending = runner.run(() => d.promise);
    d.reject(new Error("boom"));
    await expect(pending).rejects.toThrow("boom");
  });
});
