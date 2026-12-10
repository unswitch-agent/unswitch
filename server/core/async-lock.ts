// Dependency-free async serialization helpers shared across runtime, broker, and plugins.

/** Creates a FIFO async queue that runs submitted tasks one at a time in submission order. */
export function createAsyncQueue() {
  let chain: Promise<void> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(() => undefined, () => undefined);
    return next;
  };
}

/** Creates a keyed async lock where `"*"` acts as a global barrier across all keys. */
export function createKeyedLock() {
  const locks = new Map<string, Promise<void>>();
  let barrier: Promise<void> = Promise.resolve();

  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    if (key === "*") {
      const waitFor = Promise.allSettled([barrier, ...locks.values()]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      barrier = waitFor.then(() => gate);
      await waitFor;
      try {
        return await fn();
      } finally {
        release();
      }
    }
    const previous = Promise.allSettled([barrier, locks.get(key) ?? Promise.resolve()]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    locks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === chained) locks.delete(key);
    }
  };
}
