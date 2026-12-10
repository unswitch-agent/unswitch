// The timestamp is covered by the launcher's HMAC. Reject saturation for the
// short validity window so an earlier proof cannot become reusable by eviction.
export class LauncherNonces {
  private used = new Map<string, number>();
  accept(nonce: string, now = Date.now()): boolean {
    if (!/^[0-9a-f]{60}$/.test(nonce)) return false;
    const issued = parseInt(nonce.slice(0, 12), 16);
    if (issued < now - 60_000 || issued > now + 5_000) return false;
    for (const [entry, until] of this.used) if (until < now) this.used.delete(entry);
    if (this.used.has(nonce) || this.used.size >= 256) return false;
    this.used.set(nonce, issued + 60_000);
    return true;
  }
  clear() { this.used.clear(); }
}
