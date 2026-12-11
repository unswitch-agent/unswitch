import { commitPermissionChange, recoverHostChange } from "../security/permission-change.ts";
import { flushIfDirty, savePermissions, stagePermissionRecovery } from "./db.ts";

export class PermissionSaveError extends Error {
  constructor(cause: unknown) { super("The permission could not be saved.", { cause }); }
}

export function commitPermission<T extends object>(owner: T, next: Partial<T>, restrictions: Partial<T> = {}) {
  try {
    commitPermissionChange(owner, next, restrictions, () => savePermissions(true), stagePermissionRecovery);
  } catch (error) { throw new PermissionSaveError(error); }
}

/**
 * Increases require host confirmation first. Decreases always revoke at the broker,
 * including when saving the runtime restriction fails.
 */
export async function commitWithHostApproval<T>(opts: {
  isIncrease: boolean;
  applyBroker: () => Promise<void>;
  rollbackBroker: () => Promise<void>;
  commitRuntime: () => T;
}): Promise<T> {
  if (opts.isIncrease) await opts.applyBroker();
  let result: T;
  try {
    result = opts.commitRuntime();
  } catch (err) {
    return recoverHostChange(err, opts.isIncrease ? opts.rollbackBroker : opts.applyBroker);
  }
  if (!opts.isIncrease) await opts.applyBroker();
  return result;
}

/**
 * Shared multi-owner credential withdrawal helper across Voice, MCP, Garmin, and Oura.
 * Always attempts both independent withdrawals (runtime permission revocation and broker vault erasure)
 * even if the first fails, so a runtime store error never leaves a live credential in the vault and a
 * vault error never leaves chat grants active. Re-throws a descriptive error if either owner failed.
 */
export async function withdrawCredentialOwner<T = void>(opts: {
  revokeRuntime: () => void | Promise<void>;
  eraseVault: () => Promise<T>;
  cleanup?: () => void | Promise<void>;
}): Promise<T> {
  let runtimeErr: unknown;
  let vaultErr: unknown;
  let result!: T;
  try {
    await opts.revokeRuntime();
  } catch (err) {
    runtimeErr = err;
  }
  try {
    result = await opts.eraseVault();
  } catch (err) {
    vaultErr = err;
  } finally {
    if (opts.cleanup) {
      try {
        await opts.cleanup();
      } catch {
        // Best-effort post-withdrawal cache cleanup.
      }
    }
  }
  if (runtimeErr && vaultErr) {
    throw new Error("Could not finish removing credentials and permissions. Retry removal in Settings.", {
      cause: new AggregateError([runtimeErr, vaultErr]),
    });
  }
  if (vaultErr) throw vaultErr;
  if (runtimeErr) throw runtimeErr;
  return result;
}

const pendingRevocations = new WeakMap<object, Set<string>>();

/** Records a revocation key whose in-memory removal succeeded while disk persistence threw `PermissionSaveError`. */
export function recordFailedRevocation(owner: object, key: string): void {
  let keys = pendingRevocations.get(owner);
  if (!keys) pendingRevocations.set(owner, (keys = new Set()));
  keys.add(key);
}

/** Clears a recorded failed revocation key once persistence succeeds. */
export function clearPendingRevocation(owner: object, key: string): void {
  const keys = pendingRevocations.get(owner);
  if (!keys) return;
  keys.delete(key);
  if (keys.size === 0) pendingRevocations.delete(owner);
}

/**
 * When a user retries a revocation that already succeeded in memory before a previous `PermissionSaveError`,
 * flushes the dirty state to disk and clears the pending retry key. Returns `true` if a pending retry matched.
 */
export function retryPendingRevocation(owner: object, key: string): boolean {
  const keys = pendingRevocations.get(owner);
  if (!keys?.has(key)) return false;
  try {
    flushIfDirty();
  } catch (error) {
    throw new PermissionSaveError(error);
  }
  clearPendingRevocation(owner, key);
  return true;
}
