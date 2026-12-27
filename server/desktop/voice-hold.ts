// Runtime bridge for Phase 4 voice barge-in desktop holds.
// Forwards hold/release/cancel requests to the Vault Broker's DesktopAuthority when active,
// and mirrors a bounded local hold state for in-process / unit-test verification.

import { getBrokerClient, isBrokerActive } from "../broker/client.ts";

const DEFAULT_HOLD_TTL_MS = 5_500;
const MAX_HOLD_TTL_MS = 8_000;

const localHolds = new Map<string, { expiresAt: number; timer: NodeJS.Timeout }>();

export function isLocalVoiceHeld(chatId: string): boolean {
  const entry = localHolds.get(chatId);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    clearTimeout(entry.timer);
    localHolds.delete(chatId);
    return false;
  }
  return true;
}

/** Only tests use this. @internal */
export function clearLocalVoiceHolds(): void {
  for (const entry of localHolds.values()) clearTimeout(entry.timer);
  localHolds.clear();
}

export async function setVoiceDesktopHold(
  chatId: string,
  held: boolean,
  opts: { cancelActive?: boolean; ttlMs?: number } = {},
): Promise<{ held: boolean }> {
  const existing = localHolds.get(chatId);
  if (held) {
    const ttl = Math.max(500, Math.min(MAX_HOLD_TTL_MS, Math.round(opts.ttlMs ?? DEFAULT_HOLD_TTL_MS)));
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      const cur = localHolds.get(chatId);
      if (cur && cur.timer === timer) localHolds.delete(chatId);
    }, ttl);
    timer.unref?.();
    localHolds.set(chatId, { expiresAt: Date.now() + ttl, timer });
  } else if (existing) {
    clearTimeout(existing.timer);
    localHolds.delete(chatId);
  }

  if (isBrokerActive()) {
    try {
      return await getBrokerClient().call<{ held: boolean }>("agentDesktop.setVoiceHold", {
        chatId,
        held,
        ...(opts.cancelActive ? { cancelActive: true } : {}),
      });
    } catch {
      // Broker unavailable or shutting down; local state already updated.
    }
  }
  return { held: held && isLocalVoiceHeld(chatId) };
}
