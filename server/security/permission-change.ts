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
  const applyPlan = (persistOk: boolean) => {
    const plan = wasmPlanPermissionCommit({ keys: keySpecs, persist_ok: persistOk });
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const disp = plan.dispositions[i];
      if (disp === "apply-next") owner[key] = next[key]!;
      else if (disp === "apply-restriction") owner[key] = restrictions[key]!;
      else if (disp === "keep-initial") owner[key] = previous.get(key)!;
      else if (disp === "delete") delete owner[key];
    }
    return plan.committed;
  };
  let finish: ((commit: boolean) => void) | undefined;
  try {
    if (prepare) {
      Object.assign(owner, restrictions);
      finish = prepare();
      restore();
    }
    Object.assign(owner, next);
    persist();
    applyPlan(true);
    finish?.(true);
  } catch (error) {
    applyPlan(false);
    finish?.(false);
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
