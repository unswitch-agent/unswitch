// In-flight sends end with the runtime. Their revocation markers have the same lifetime.
const revisions = new WeakMap<object, number>();
let nextRevision = 0;
export const permissionRevision = (owner: object) => revisions.get(owner) ?? 0;
export function invalidatePendingSends(owner: object) {
  revisions.set(owner, ++nextRevision);
}
