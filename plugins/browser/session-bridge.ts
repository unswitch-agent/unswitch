// Runtime-side per-chat browser scope coordination, ref lookup cache, and takeover handoff waiters.
// Authoritative VM lifecycle, network policy, and mode state live in the outside Vault Broker (`BrowserAuthority`).
import type { BrowserElementRef, BrowserSessionSnapshot } from "../../server/broker/browser-authority.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { BROWSER_TAB_CRASHED } from "../../shared/browser-navigation.ts";
import { emit, LOCAL_USER } from "../../server/store/db.ts";

interface TakeoverWaiter {
  scopeId: string;
  chatId: string;
  reason: string;
  sawTakeover: boolean;
  resolve: (outcome: { resumed: boolean; cancelled: boolean; url: string }) => void;
}

class BrowserSessionBridge {
  private chatScopes = new Map<string, BrowserSessionSnapshot>();
  private refCache = new Map<string, Map<string, BrowserElementRef>>();
  private takeoverWaiters = new Map<string, TakeoverWaiter>();

  getSnapshotForChat(chatId: string): BrowserSessionSnapshot | undefined {
    return this.chatScopes.get(chatId);
  }

  getActiveSnapshot(): BrowserSessionSnapshot | null {
    const first = this.chatScopes.values().next().value;
    return first ?? null;
  }

  /** The broker can stop a session while nobody watches it, for example after idle time. Forget it before the next review. */
  async liveScope(chatId: string): Promise<string> {
    const known = this.chatScopes.get(chatId)?.scopeId;
    if (!known) return "new";
    const live = await getBrokerClient().call<BrowserSessionSnapshot | null>("browser.current", { chatId });
    if (live?.scopeId === known) return known;
    this.updateSnapshot(null, known);
    return "new";
  }

  updateSnapshot(snapshot: BrowserSessionSnapshot | null, clearedScopeId?: string): void {
    if (!snapshot) {
      if (clearedScopeId) {
        for (const [chatId, s] of this.chatScopes) {
          if (s.scopeId === clearedScopeId) this.chatScopes.delete(chatId);
        }
        this.refCache.delete(clearedScopeId);
        this.resolveTakeover(clearedScopeId, { resumed: false, cancelled: true, url: "" });
      } else {
        this.chatScopes.clear();
        this.refCache.clear();
        for (const scopeId of Array.from(this.takeoverWaiters.keys())) {
          this.resolveTakeover(scopeId, { resumed: false, cancelled: true, url: "" });
        }
      }
      emit(LOCAL_USER, {
        type: "plugin.event",
        pluginId: "browser",
        event: "session",
        payload: { active: null, takeoverPending: null },
      });
      return;
    }

    const latest = this.chatScopes.get(snapshot.chatId);
    if (latest?.scopeId === snapshot.scopeId && (latest.permissionRevision ?? 0) > (snapshot.permissionRevision ?? 0)) return;
    // Only 1 browser VM globally (`MAX_BROWSER_SESSIONS = 1`).
    for (const [cid, s] of this.chatScopes) {
      if (s.scopeId !== snapshot.scopeId) {
        this.chatScopes.delete(cid);
        this.refCache.delete(s.scopeId);
      }
    }
    const previous = this.chatScopes.get(snapshot.chatId);
    if (previous?.scopeId === snapshot.scopeId &&
        (previous.modeEpoch !== snapshot.modeEpoch || previous.docEpoch !== snapshot.docEpoch)) this.clearRefs(snapshot.scopeId);
    this.chatScopes.set(snapshot.chatId, snapshot);
    const waiter = this.takeoverWaiters.get(snapshot.scopeId);
    if (waiter) {
      if (snapshot.mode === "takeover") {
        waiter.sawTakeover = true;
      } else if (snapshot.mode === "agent" && waiter.sawTakeover) {
        this.resolveTakeover(snapshot.scopeId, { resumed: true, cancelled: false, url: snapshot.currentUrl });
      }
    }
    emit(LOCAL_USER, {
      type: "plugin.event",
      pluginId: "browser",
      event: "session",
      payload: {
        active: snapshot,
        takeoverPending: this.pendingTakeoverInfo(snapshot.scopeId),
      },
    });
  }

  cacheRefs(scopeId: string, elements: readonly BrowserElementRef[]): void {
    const map = new Map<string, BrowserElementRef>();
    for (const el of elements) map.set(el.ref, el);
    this.refCache.set(scopeId, map);
  }

  clearRefs(scopeId: string): void {
    this.refCache.delete(scopeId);
  }

  getCachedRef(chatId: string, ref: string): BrowserElementRef | undefined {
    const snap = this.chatScopes.get(chatId);
    if (!snap) return undefined;
    return this.refCache.get(snap.scopeId)?.get(ref);
  }

  pendingTakeoverInfo(scopeId: string): { scopeId: string; chatId: string; reason: string } | null {
    const w = this.takeoverWaiters.get(scopeId);
    return w ? { scopeId: w.scopeId, chatId: w.chatId, reason: w.reason } : null;
  }

  waitForTakeoverReturn(
    scopeId: string,
    chatId: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<{ resumed: boolean; cancelled: boolean; url: string }> {
    return new Promise((resolve) => {
      this.resolveTakeover(scopeId, { resumed: false, cancelled: true, url: "" });
      const onAbort = () => {
        this.resolveTakeover(scopeId, { resumed: false, cancelled: true, url: "" });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const active = this.chatScopes.get(chatId) ?? null;
      this.takeoverWaiters.set(scopeId, {
        scopeId,
        chatId,
        reason,
        sawTakeover: active?.mode === "takeover",
        resolve: (outcome) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(outcome);
        },
      });
      emit(LOCAL_USER, {
        type: "plugin.event",
        pluginId: "browser",
        event: "session",
        payload: { active, takeoverPending: { scopeId, chatId, reason } },
      });
      if (signal?.aborted) onAbort();
    });
  }

  resolveTakeover(scopeId: string, outcome: { resumed: boolean; cancelled: boolean; url: string }): void {
    const w = this.takeoverWaiters.get(scopeId);
    if (!w) return;
    this.takeoverWaiters.delete(scopeId);
    w.resolve(outcome);
  }

  async stopAll(scopeId?: string): Promise<{ stopped: boolean; stopDurationMs: number | null }> {
    const res = await getBrokerClient().call<{ stopped: boolean; stopDurationMs: number | null }>(
      "browser.stop",
      scopeId ? { scopeId } : {},
    );
    this.updateSnapshot(null, scopeId);
    return res;
  }

  async stopForChat(chatId: string): Promise<void> {
    const snap = this.chatScopes.get(chatId);
    await getBrokerClient().call("browser.stopForChat", { chatId }).catch(() => {});
    if (snap) this.updateSnapshot(null, snap.scopeId);
  }

  async setTurnActive(chatId: string, active: boolean): Promise<void> {
    await getBrokerClient().call("browser.setTurnActive", { chatId, active }).catch(() => {});
    const snap = this.chatScopes.get(chatId);
    if (snap) {
      this.updateSnapshot({ ...snap, turnActive: active });
    }
  }

  async ensureImageInstalling(): Promise<void> {
    await getBrokerClient().call("browser.installImage", {}).catch(() => {});
  }

  async cancelImageInstall(): Promise<void> {
    await getBrokerClient().call("browser.cancelInstall", {}).catch(() => {});
  }
}

export const browserBridge = new BrowserSessionBridge();

/** Forget a session the broker closed after a tab crash, so the next browser_open starts a new one. */
export function forgetsCrashedSession(spec: ToolSpec): ToolSpec {
  return { ...spec, run: async (args, ctx, signal) => {
    try {
      return await spec.run(args, ctx, signal);
    } catch (error) {
      if (error instanceof Error && error.message === BROWSER_TAB_CRASHED) await browserBridge.stopForChat(ctx.chatId);
      throw error;
    }
  } };
}
