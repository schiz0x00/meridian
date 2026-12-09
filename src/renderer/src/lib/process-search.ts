/**
 * "Latest wins" runner for debounced process searching (review R1 #1).
 *
 * Each `run` gets a monotonically increasing sequence number. When the
 * underlying async work settles, only the most recent (non-invalidated)
 * run reports its value; superseded runs resolve as `{ stale: true }`
 * and their results must be ignored by the caller. Errors from stale
 * runs are likewise swallowed into `{ stale: true }`; errors from the
 * latest run propagate.
 */
export interface LatestSearchResult<T> {
  stale: boolean;
  value?: T;
}

export interface LatestSearchRunner {
  run<T>(fn: () => Promise<T>): Promise<LatestSearchResult<T>>;
  /** Mark every in-flight run stale (e.g. leaving search-all mode). */
  invalidate(): void;
}

export function createLatestSearchRunner(): LatestSearchRunner {
  let seq = 0;
  return {
    async run<T>(fn: () => Promise<T>): Promise<LatestSearchResult<T>> {
      const mine = ++seq;
      try {
        const value = await fn();
        return mine === seq ? { stale: false, value } : { stale: true };
      } catch (error) {
        if (mine !== seq) return { stale: true };
        throw error;
      }
    },
    invalidate(): void {
      seq += 1;
    },
  };
}

/** Debounce delay for re-running an all-processes search (ms). */
export const PROCESS_SEARCH_DEBOUNCE_MS = 350;
