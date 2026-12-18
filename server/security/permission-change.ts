import { wasmPlanPermissionCommit } from "./policy-kernel.mjs";

// Permission owners stage a replacement synchronously. Only restrictions may survive a failed commit.
export function commitPermissionChange<T extends object>(owner: T, next: Partial<T>, restrictions: Partial<T>, persist: () => void, prepare?: () => (commit: boolean) => void): void {
  const previous = new Map<keyof T, T[keyof T]>();
  const keys = [...new Set(Object.keys({ ...next, ...restrictions }) as (keyof T)[])];
  for (const key of keys) if (Object.hasOwn(owner, key)) previous.set(key, owner[key]);
  const keySpecs = keys.map((key) => ({
    had_initial: previous.has(key),
    has_next: Object.hasOwn(next, key),
    has_restriction: Object.hasOwn(restrictions, key),
  }));
  const restore = () => {
    for (const key of keys) {
      if (previous.has(key)) owner[key] = previous.get(key)!;
      else delete owner[key];
    }
  };
  let finish: ((commit: boolean) => void) | undefined;
  try {
    if (prepare) {
      Object.assign(owner, restrictions);
      finish = prepare();
      restore();
    }
    // Get the proposed success plan before exposing any increase. A broken or
    // incompatible kernel must never leave a partial grant in memory or on disk.
    const plan = wasmPlanPermissionCommit({ keys: keySpecs, persist_ok: true });
    if (plan?.committed !== true || !Array.isArray(plan.dispositions) ||
        plan.dispositions.length !== keys.length || keySpecs.some((spec, i) =>
          plan.dispositions[i] !== (spec.has_next ? "apply-next" : spec.had_initial ? "keep-initial" : "keep-absent"))) {
      throw new Error("Invalid permission commit plan.");
    }
    for (const [i, key] of keys.entries()) {
      if (plan.dispositions[i] === "apply-next") owner[key] = next[key]!;
    }
    persist();
    finish?.(true);
  } catch (error) {
    // The module itself may be unavailable. Recovery cannot depend on another
    // call into WASM, and the restrictive checkpoint must always be finalized.
    try {
      try {
        restore();
        Object.assign(owner, restrictions);
      } finally {
        finish?.(false);
      }
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], "Permission change and recovery failed.");
    }
    throw error;
  }
}

/** Preserve the original save failure as well as any host rollback or revocation failure. */
export async function recoverHostChange(saveError: unknown, recover: () => Promise<void>): Promise<never> {
  try {
    await recover();
  } catch (hostError) {
    throw new Error("The permission could not be saved or reconciled with the host. Restart and review permissions in Settings.", {
      cause: new AggregateError([saveError, hostError]),
    });
  }
  throw saveError;
}
