import type { TestContext } from "node:test";

const WORKER_TIMEOUT_MS = 25_000;

/** Makes the next document workers run out of time at once. Later ones keep their full time. */
export function documentTimeouts(t: TestContext, count: number): { left: number } {
  const timers = { left: count };
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (run: () => void, ms?: number) => {
    if (ms !== WORKER_TIMEOUT_MS || timers.left === 0) return original(run, ms);
    timers.left--;
    return original(run, 0);
  });
  return timers;
}
