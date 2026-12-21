// In-flight sends end with the runtime. Their revocation markers have the same lifetime.
const revisions = new WeakMap<object, number>();
let nextRevision = 0;
export const permissionRevision = (owner: object) => revisions.get(owner) ?? 0;

/** A call waiting for its provider, bound to the permissions it was reviewed under. */
interface WaitingCall { unchanged(): boolean; adopt(): void }
const waiting = new Set<WaitingCall>();
export async function whileWaiting<T>(call: WaitingCall, work: () => T | Promise<T>): Promise<T> {
  waiting.add(call);
  try { return await work(); } finally { waiting.delete(call); }
}

/**
 * Save a choice that only adds access. Saving changes the permissions a waiting call is bound to, so without
 * this the call that asked for the choice would look revoked. The save itself must be synchronous. A call whose
 * permissions had already changed is left alone and stops, as does every call if the save fails.
 */
export function widenPermission<T>(save: () => T): T {
  const current = [...waiting].filter(call => call.unchanged());
  const saved = save();
  for (const call of current) call.adopt();
  return saved;
}

export function invalidatePendingSends(owner: object) {
  revisions.set(owner, ++nextRevision);
}
