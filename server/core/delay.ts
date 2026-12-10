// Shared abort-aware delay helper so retries/backoffs never leak timers or hang after cancellation.

function defaultAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Aborted");
  err.name = "AbortError";
  return err;
}

export function abortableDelay(
  ms: number,
  signal?: AbortSignal,
  makeError: (reason?: unknown) => Error = defaultAbortError,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeError(signal.reason));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
