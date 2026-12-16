// The event stream is unique to this page, including when several tabs share the same login.
// Keep its Live capability in memory only. Losing the stream also drops microphone ownership.
let owner: string | undefined;
const listeners = new Set<() => void>();

export function currentLiveOwner(): string | undefined {
  return owner;
}

export function replaceLiveOwner(token?: string): void {
  if (owner === token) return;
  const previous = owner;
  owner = token;
  if (previous) for (const lost of listeners) lost();
}

export function onLiveOwnerLost(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
