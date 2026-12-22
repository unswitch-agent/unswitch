// What automatic runs were missing. Nobody is there to answer a card, so the vault keeps the exact choice that card
// would have offered. A signed click that repeats it can save it later. Nothing here allows a request by itself.
import { isDeepStrictEqual } from "node:util";
import type { DispatchPermission } from "../../shared/dispatch-permissions.ts";

interface Refusal<Saved> { permission: DispatchPermission; current: () => boolean; save: () => Saved }
const MAX_REFUSALS = 128;

export class RefusedPermissions<Saved> {
  private readonly refusals = new Map<string, Refusal<Saved>>();

  /** One missing permission keeps one offer, so a parallel call cannot replace the one a stopped run already shows. */
  add(id: string, refusal: Refusal<Saved>): DispatchPermission {
    const kept = this.refusals.get(id);
    if (kept?.current()) return kept.permission;
    this.refusals.delete(id);
    if (this.refusals.size >= MAX_REFUSALS) this.refusals.delete(this.refusals.keys().next().value ?? "");
    this.refusals.set(id, refusal);
    return refusal.permission;
  }

  /** `shown` comes from the signed click. It must match every field of the offer. */
  choice(shown: unknown, live: () => boolean): (() => Saved) | undefined {
    const [id, refusal] = [...this.refusals].find(([, entry]) => isDeepStrictEqual(entry.permission, shown)) ?? [];
    if (!id || !refusal) return;
    return () => {
      if (!live() || this.refusals.get(id) !== refusal || !refusal.current()) throw new Error("The permission changed. Review the request again.");
      const saved = refusal.save();
      this.refusals.delete(id);
      return saved;
    };
  }

  clear() { this.refusals.clear(); }
}
