/** Questions a person answers while the broker request that asked is still running, by request ID. */
export type PendingAnswers = Map<number, (answer: string) => void>;

export function askPerson(
  pending: PendingAnswers, reqId: number, emitEvent: (event: unknown) => void, prompt: unknown, signal: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Sign-in was cancelled."));
    const onAbort = () => {
      pending.delete(reqId);
      reject(new Error("Sign-in was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.set(reqId, answer => {
      signal.removeEventListener("abort", onAbort);
      resolve(answer);
    });
    emitEvent({ kind: "prompt", reqId, prompt });
  });
}
