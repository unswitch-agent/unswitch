import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { BrokerFrame } from "./protocol.ts";

type ProviderCheck = () => Promise<void>;
const current = new AsyncLocalStorage<ProviderCheck | undefined>();

export const withProviderAuthority = <T>(check: ProviderCheck | undefined, work: () => T): T => current.run(check, work);
export const providerAuthority = () => current.getStore();
export const authorizeProviderSend = () => current.getStore()?.();

/** Broker-local credential checks run after the runtime replies and immediately before delivery. */
export function withCredentialCheck<T>(check: () => void, work: () => T): T {
  check();
  const parent = providerAuthority();
  return withProviderAuthority(async () => { await parent?.(); check(); }, work);
}

/** A broker asks the owning runtime for a fresh decision after asynchronous preparation.
 * Each reply is valid for one waiting send on this private channel. */
export class ProviderCheckChannel {
  private closed = false;
  private pending = new Map<string, (allowed: boolean) => void>();
  constructor(private send: (frame: BrokerFrame) => void) {}

  check(authority: string, signal: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(new Error("The provider authorization channel is closed."));
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    deadline.throwIfAborted();
    const nonce = randomUUID();
    return new Promise((resolve, reject) => {
      const deny = () => this.answer(nonce, false);
      this.pending.set(nonce, allowed => {
        deadline.removeEventListener("abort", deny);
        if (allowed) resolve();
        else reject(new Error("The provider permission changed or expired. Review the request again."));
      });
      deadline.addEventListener("abort", deny, { once: true });
      this.send({ type: "authority_check", authority, nonce });
    });
  }

  answer(nonce: string, allowed: boolean) {
    const finish = this.pending.get(nonce);
    this.pending.delete(nonce);
    finish?.(allowed);
  }

  close() {
    this.closed = true;
    for (const nonce of this.pending.keys()) this.answer(nonce, false);
  }
}
