// Permission owners stage a replacement synchronously. Only restrictions may survive a failed commit.
export function commitPermissionChange<T extends object>(owner: T, next: Partial<T>, restrictions: Partial<T>, persist: () => void, prepare?: () => (commit: boolean) => void): void {
  const previous = new Map<keyof T, T[keyof T]>();
  const keys = new Set(Object.keys({ ...next, ...restrictions }) as (keyof T)[]);
  for (const key of keys) if (Object.hasOwn(owner, key)) previous.set(key, owner[key]);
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
    Object.assign(owner, next);
    persist();
    finish?.(true);
  } catch (error) {
    restore();
    Object.assign(owner, restrictions);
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
