// Client-side state, signed SSE frame stream, renewable presence heartbeat, coalesced input
// batching, and priority Stop hooks for Gate 1 Hosted Browser.
import type { BrowserNavigation } from "@shared/browser-navigation";
import { apiFetch } from "@/lib/api";
import { t } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { setBrowserChatTyping, setBrowserSitePermission } from "@/lib/useBrowserLogins";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useChatWaits } from "@/features/chat/useChatWaits";
import { useBrowserShape } from "./useBrowserShape";
import { useBrowserView } from "./useBrowserView";
import { createBrowserRenderer, type PaintedFrame } from "./browser-frames";
import { createInputQueue, MAX_INSERT_LENGTH, textInputEvents, type InputEventItem } from "./takeover-input";
import { createTouchInput } from "./takeover-touch";

export interface BrowserBlockedOriginView {
  origin: string;
  navigation?: true;
  resourceParent?: string;
  reason: string;
  hardDenied: boolean;
  resources: Array<"style" | "script" | "font" | "image">;
  count: number;
  lastSeenAt: number;
}

export interface BrowserMetricsView {
  coldStartMs: number;
  sandboxVerified: boolean;
  chromiumVersion: string;
  requestsAllowed: number;
  requestsDenied: number;
  requestsFailed: number;
  peakActiveWorkers: number;
  framesReceived: number;
  framesDropped: number;
  lastFrameAgeMs: number;
  lastInputLatencyMs: number;
  stopDurationMs: number | null;
}

export interface BrowserSessionView {
  scopeId: string;
  chatId: string;
  controllerSessionId: string | null;
  mode: "agent" | "takeover" | "paused";
  modeEpoch: number;
  docEpoch: number;
  navigationEpoch: number;
  pauseReason: string | null;
  resumeTakeover?: boolean;
  cookieSyncFailed?: boolean;
  turnActive: boolean;
  /** More than 1 when the browser runs on an emulated processor, and needs that much more time. */
  pace?: number;
  currentUrl: string;
  currentTitle: string;
  filePicker?: import("@shared/browser-navigation").BrowserFilePicker;
  sessionActions?: boolean;
  resourceOrigins?: string[];
  permissionRevision?: number;
  approvedOrigins: string[];
  blockedOrigins: BrowserBlockedOriginView[];
  viewport: { width: number; height: number };
  metrics: BrowserMetricsView;
}

export interface BrowserInstallView {
  state: "idle" | "downloading" | "assembling" | "verifying" | "ready" | "error";
  percent: number;
  detail: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface BrowserStatusPayload {
  image: {
    installed: boolean;
    ready: boolean;
    disabled: boolean;
    disabledReason?: string;
    version?: number;
    chromiumVersion?: string;
    chromiumMajor?: number;
    hardwareAccel: { available: boolean; engine: "hvf" | "kvm" | "tcg" | "none"; reason?: string };
    reason?: string;
  };
  install?: BrowserInstallView;
  active: BrowserSessionView | null;
  egressPool: { active: number; queued: number; maxWorkers: number; maxQueue: number };
  lastStopDurationMs: number | null;
  maxSessions: number;
  takeoverPending: { scopeId: string; chatId: string; reason: string } | null;
}

interface BrowserStoreState {
  active: BrowserSessionView | null;
  takeoverPending: { scopeId: string; chatId: string; reason: string } | null;
  /** What the person chose. Undefined follows the width of the window. */
  minimized: boolean | undefined;
  streamError: string | null;
}

let storeState: BrowserStoreState = {
  active: null,
  takeoverPending: null,
  minimized: undefined,
  streamError: null,
};

const listeners = new Set<() => void>();
function emitStore() {
  for (const fn of listeners) fn();
}

function setStore(patch: Partial<BrowserStoreState>) {
  const next = patch.active;
  const prev = storeState.active;
  // A late heartbeat must not restore a stale takeover or send input to a previous document.
  if (prev && next && prev.scopeId === next.scopeId &&
      ((next.permissionRevision ?? 0) < (prev.permissionRevision ?? 0) || next.modeEpoch < prev.modeEpoch || (next.modeEpoch === prev.modeEpoch && next.docEpoch < prev.docEpoch))) return;
  storeState = { ...storeState, ...patch };
  if (next !== undefined) {
    useApp.getState().set({ voiceSuspendedByPlugin: next?.mode === "takeover" || next?.resumeTakeover === true });
  }
  emitStore();
}

export function handleBrowserPluginEvent(event: string, data: unknown): void {
  if (event !== "session" || !data || typeof data !== "object") return;
  const payload = data as {
    active?: BrowserSessionView | null;
    takeoverPending?: { scopeId: string; chatId: string; reason: string } | null;
  };
  const nextActive = payload.active ?? null;
  const opening = !storeState.active && Boolean(nextActive);
  setStore({
    active: nextActive,
    takeoverPending: payload.takeoverPending ?? null,
    ...(opening ? { minimized: undefined, streamError: null } : {}),
  });
}

async function postBrowserJson<T = unknown>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout((path === "/navigate" ? 35_000 : 12_000) * (storeState.active?.pace ?? 1));
  const res = await apiFetch(`/api/plugins/browser${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const err = (await res.json()) as { error?: unknown };
      if (typeof err?.error === "string") msg = err.error;
    } catch {
      // Non-JSON error body.
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export async function fetchBrowserStatus(): Promise<BrowserStatusPayload> {
  const before = storeState.active;
  const res = await apiFetch("/api/plugins/browser/status", { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Status check failed (${res.status})`);
  const data = (await res.json()) as BrowserStatusPayload;
  if (storeState.active === before) setStore({
    active: data.active,
    takeoverPending: data.takeoverPending ?? null,
  });
  return data;
}

export async function stopHostedBrowser(scopeId?: string, stopChat = false): Promise<void> {
  await postBrowserJson("/stop", { ...(scopeId ? { scopeId } : {}), stopChat });
  if (!scopeId || scopeId === storeState.active?.scopeId) setStore({ active: null, takeoverPending: null, streamError: null });
}

export async function startBrowserImageInstall(): Promise<{ install: BrowserInstallView }> {
  return await postBrowserJson<{ install: BrowserInstallView }>("/install", {});
}

export async function cancelBrowserImageInstall(): Promise<{ install: BrowserInstallView }> {
  return await postBrowserJson<{ install: BrowserInstallView }>("/install/cancel", {});
}

export async function removeBrowserImage(): Promise<{ install: BrowserInstallView }> {
  const res = await apiFetch("/api/plugins/browser/image", { method: "DELETE" });
  if (!res.ok) throw new Error(`Image removal failed (${res.status})`);
  setStore({ active: null, takeoverPending: null, streamError: null });
  return (await res.json()) as { install: BrowserInstallView };
}

export function isBrowserInstallActive(install?: BrowserInstallView | null): boolean {
  return (
    install?.state === "downloading" ||
    install?.state === "assembling" ||
    install?.state === "verifying"
  );
}

export function useBrowserStatus() {
  const [status, setStatus] = useState<BrowserStatusPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [busyAction, setBusyAction] = useState<"install" | "cancel" | "remove" | null>(null);

  const reload = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const next = await fetchBrowserStatus();
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Hosted Browser status.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload(false);
  }, [reload]);

  const installActive = isBrowserInstallActive(status?.install);
  useEffect(() => {
    if (!installActive) return;
    const timer = window.setInterval(() => {
      void reload(true);
    }, 1_500);
    return () => window.clearInterval(timer);
  }, [installActive, reload]);

  const onInstall = useCallback(async () => {
    setBusyAction("install");
    setError(null);
    try {
      await startBrowserImageInstall();
      await reload(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start Browser VM setup.");
    } finally {
      setBusyAction(null);
    }
  }, [reload]);

  const onCancelInstall = useCallback(async () => {
    setBusyAction("cancel");
    try {
      await cancelBrowserImageInstall();
      await reload(true);
    } finally {
      setBusyAction(null);
    }
  }, [reload]);

  const onRemoveImage = useCallback(async () => {
    setBusyAction("remove");
    try {
      await removeBrowserImage();
      await reload(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove Browser VM image.");
    } finally {
      setBusyAction(null);
    }
  }, [reload]);

  const onStop = useCallback(async () => {
    setStopping(true);
    try {
      await stopHostedBrowser(status?.active?.scopeId, false);
      await reload(true);
    } finally {
      setStopping(false);
    }
  }, [reload, status?.active?.scopeId]);

  return {
    status,
    loading,
    error,
    stopping,
    busyAction,
    installActive,
    reload: () => reload(false),
    onInstall,
    onCancelInstall,
    onRemoveImage,
    onStop,
  };
}

/** Drops the choice to have the view open, and keeps the choice to have it out of the way. */
const followWidth = () => { if (storeState.minimized === false) setStore({ minimized: undefined }); };

export function useBrowserPanel() {
  const [state, setState] = useState<BrowserStoreState>(storeState);
  const commands = useRef(new Map<string, AbortController>());
  const [pending, setPending] = useState<string[]>([]);
  const [connection, setConnection] = useState(0);
  const retryCount = useRef(0);
  // Frame attachment and DOM readiness invalidate input refs, but do not
  // retry a blocked request. Keep the hint until a main page navigation.
  const [reloadTarget, setReloadTarget] = useState<{ scopeId: string; navigationEpoch: number } | null>(null);
  const noticesRef = useRef<HTMLDivElement | null>(null);
  const reloading = pending.includes("navigate") || pending.includes("reload");
  const busy = reloading || pending.includes("mode");
  const [blockedOpen, setBlockedOpen] = useState<boolean | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const paintedFrameRef = useRef<PaintedFrame | null>(null);
  const rendererRef = useRef<ReturnType<typeof createBrowserRenderer> | null>(null);
  const inputSeqRef = useRef(0);
  const queue = useRef<ReturnType<typeof createInputQueue> | null>(null);
  const touch = useRef<ReturnType<typeof createTouchInput> | null>(null);
  const textRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const sync = () => setState(storeState);
    listeners.add(sync);
    const refresh = () => { void fetchBrowserStatus().catch(() => {}); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      listeners.delete(sync);
      useApp.getState().set({ voiceSuspendedByPlugin: false });
    };
  }, []);

  const active = state.active;
  const chat = useApp(s => s.chats.find(c => c.id === active?.chatId && !c.scheduledTaskId && !c.todayRunId));
  const scopeId = active?.scopeId ?? null;
  const { ownsView, moveHere } = useBrowserView(scopeId);
  const viewId = ownsView ? scopeId : null;
  const mode = active?.mode ?? null;
  const modeEpoch = active?.modeEpoch ?? 0;

  const waits = useChatWaits(active?.chatId);
  const { shape, narrow } = useBrowserShape({ minimized: state.minimized, ownsView, takeover: mode === "takeover", waits, forget: followWidth });
  const minimized = shape !== "full";

  const docEpoch = active?.docEpoch ?? 0;
  const navigationEpoch = active?.navigationEpoch;
  const currentUrl = active?.currentUrl;
  useEffect(() => setBlockedOpen(null), [scopeId, navigationEpoch]);

  const cancelCommands = useCallback(() => {
    for (const request of commands.current.values()) request.abort();
    commands.current.clear();
    setPending([]);
  }, []);

  // A pause supersedes any unfinished takeover/reload, including one awaiting a response.
  const pauseEpoch = mode === "paused" ? modeEpoch : null;
  useLayoutEffect(() => {
    if (pauseEpoch !== null) cancelCommands();
  }, [pauseEpoch, cancelCommands]);
  useLayoutEffect(() => {
    retryCount.current = 0;
    return cancelCommands;
  }, [viewId, cancelCommands]);

  // A hidden window releases its stream and canvas, but the same session may
  // reclaim them. Keep at most one frame in memory until the session changes.
  useLayoutEffect(() => () => {
    paintedFrameRef.current = null;
  }, [scopeId]);

  useLayoutEffect(() => {
    if (active?.filePicker?.id && noticesRef.current) noticesRef.current.scrollTop = 0;
  }, [active?.filePicker?.id, mode]);

  useLayoutEffect(() => {
    if (!scopeId || !ownsView || mode !== "takeover" || minimized || reloading) return;
    let refreshing = false;
    const input = createInputQueue(
      async (events, signal) => {
        const reply = await postBrowserJson<{ accepted: boolean }>("/input", {
          scopeId, modeEpoch, docEpoch, seq: ++inputSeqRef.current, events,
        }, signal);
        // Embedded sign-in widgets can change the document before the
        // corresponding stream update arrives. Refresh state, never input.
        if (!reply.accepted && !signal.aborted && !refreshing) {
          refreshing = true;
          void fetchBrowserStatus().catch(() => {}).finally(() => { refreshing = false; });
        }
        return reply;
      },
      () => {
        const app = useApp.getState();
        const message = t("browser.takeover.inputFailed");
        if (!app.toasts.some(item => item.text === message)) app.toast(message, "bad");
      },
    );
    queue.current = input;
    const finger = createTouchInput((item, immediate) => input.enqueue([item], immediate));
    touch.current = finger;
    return () => {
      finger.dispose();
      touch.current = null;
      input.dispose();
      queue.current = null;
    };
  }, [scopeId, ownsView, mode, modeEpoch, docEpoch, minimized, reloading]);

  // Signed `fetch()` SSE stream for live JPEG frames & broker state updates.
  useEffect(() => {
    if (!viewId) return;
    const scopeId = viewId;
    const abort = new AbortController();
    const { signal } = abort;
    let idle: number;
    let retry: number;
    const current = () => !signal.aborted && storeState.active?.scopeId === scopeId;
    const disconnected = () => {
      if (!current()) return;
      abort.abort();
      setStore({ streamError: t("browser.panel.disconnected") });
      const delay = Math.min(10_000, 1000 * 2 ** retryCount.current++);
      retry = window.setTimeout(() => {
        if (storeState.active?.scopeId !== scopeId) return;
        void fetchBrowserStatus().catch(() => {});
        setConnection(n => n + 1);
      }, delay);
    };
    // The server sends a ping every 15s even on a completely static page.
    const watch = (ms: number) => {
      window.clearTimeout(idle);
      idle = window.setTimeout(disconnected, ms);
    };
    watch(12_000);
    const renderer = createBrowserRenderer(
      () => current() ? storeState.active : null,
      () => canvasRef.current,
      paintedFrameRef,
    );

    const runStream = async () => {
      try {
        const res = await apiFetch("/api/plugins/browser/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scopeId }),
          signal: abort.signal,
        });
        if (!current()) return;
        if (!res.ok || !res.body) return disconnected();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let currentEvent = "message";
        let currentData = "";

        const dispatch = () => {
          if (!currentData || !current()) return;
          try {
            const parsed = JSON.parse(currentData) as Record<string, unknown>;
            if (currentEvent === "state" && parsed.state) {
              const snap = parsed.state as BrowserSessionView;
              if (snap.scopeId !== scopeId) return;
              retryCount.current = 0;
              setStore({
                streamError: null,
                active: snap,
                takeoverPending: (parsed.takeoverPending as BrowserStoreState["takeoverPending"]) ?? null,
              });
              // Restore local pixels only after the paired stream confirms the session.
              if (!rendererRef.current) {
                rendererRef.current = renderer;
                renderer.restore();
              }
            } else if (currentEvent === "frame" && typeof parsed.jpegBase64 === "string") {
              renderer.receive({
                seq: Number(parsed.seq) || 0,
                docEpoch: Number(parsed.docEpoch) || 0,
                modeEpoch: Number(parsed.modeEpoch) || 0,
                width: Number(parsed.width) || 1280,
                height: Number(parsed.height) || 800,
                jpegBase64: parsed.jpegBase64,
              });
            } else if (currentEvent === "stopped") {
              setStore({ active: null, takeoverPending: null, streamError: null });
              abort.abort();
            } else if (currentEvent === "error") {
              disconnected();
            }
          } catch {
            // Ignore malformed SSE chunk.
          }
          currentEvent = "message";
          currentData = "";
        };

        while (!abort.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) return disconnected();
          if (!current()) return;
          watch(25_000);
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, "");
            buffer = buffer.slice(idx + 1);
            if (line === "") {
              dispatch();
            } else if (line.startsWith("event:")) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              currentData += (currentData ? "\n" : "") + line.slice(5).trim();
            }
          }
        }
      } catch {
        disconnected();
      }
    };

    // Only the window showing this stream may renew presence. Never accumulate
    // outstanding heartbeats behind a stalled stream or another window's requests.
    let sending = false;
    const heartbeat = async (refresh = false) => {
      if (!current() || sending || document.visibilityState === "hidden") return;
      sending = true;
      try {
        const lastFrameSeq = renderer.lastFrameSeq();
        const requestFrame = rendererRef.current === renderer && !!canvasRef.current && (refresh || !lastFrameSeq);
        const snap = await postBrowserJson<BrowserSessionView>("/heartbeat", {
          scopeId, visible: true, lastFrameSeq, ...(requestFrame ? { requestFrame } : {}),
        }, signal);
        if (current()) setStore({ active: snap });
      } catch {
        disconnected();
      } finally {
        sending = false;
      }
    };
    // A covered window can lose its canvas backing store without changing
    // visibility or reconnecting. Focus must repaint even on a static site.
    const onReturn = () => {
      if (!current() || document.visibilityState === "hidden" || !canvasRef.current) return;
      rendererRef.current?.restore();
      void heartbeat(true);
    };
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return onReturn();
      if (current()) void postBrowserJson("/heartbeat", { scopeId, visible: false }).catch(() => {});
    };
    void runStream();
    void heartbeat();
    const recovery = window.setTimeout(() => {
      if (!renderer.lastFrameSeq() && canvasRef.current) void heartbeat();
    }, 1_500);
    const timer = window.setInterval(heartbeat, 6_000);
    window.addEventListener("focus", onReturn);
    window.addEventListener("pageshow", onReturn);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      abort.abort();
      window.clearTimeout(idle);
      window.clearTimeout(retry);
      window.clearTimeout(recovery);
      window.clearInterval(timer);
      window.removeEventListener("focus", onReturn);
      window.removeEventListener("pageshow", onReturn);
      document.removeEventListener("visibilitychange", onVisibility);
      rendererRef.current = null;
    };
  }, [viewId, connection]);

  useEffect(() => {
    rendererRef.current?.advance();
  }, [docEpoch, modeEpoch]);

  // Each shape has a canvas of its own on the same stream. A button has none.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !viewId) return;
    const restore = () => rendererRef.current?.restore();
    restore();
    canvas.addEventListener("contextrestored", restore);
    return () => canvas.removeEventListener("contextrestored", restore);
  }, [shape, viewId]);

  // Priority Escape key handler when panel is open and no dialog is focused.
  useEffect(() => {
    if (!viewId || minimized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && mode !== "takeover" && !document.querySelector('[role="dialog"]')) {
        e.preventDefault();
        void stopHostedBrowser(viewId, true).catch(() => useApp.getState().toast(t("browser.action.stopFailed"), "bad"));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewId, mode, minimized]);

  const queueInput = (item: InputEventItem, immediate = false) => queue.current?.enqueue([item], immediate);

  const insertText = (value: string, pressEnter = false) => {
    if (!queue.current) return false;
    if (value.length > MAX_INSERT_LENGTH) {
      useApp.getState().toast(t("browser.takeover.tooLong", { limit: MAX_INSERT_LENGTH }), "bad");
      return false;
    }
    queue.current.enqueue(textInputEvents(value, pressEnter), true);
    return true;
  };

  const sendMobileText = (pressEnter: boolean) => {
    const input = textRef.current;
    if (input && insertText(input.value, pressEnter)) input.value = "";
  };

  // Serialize conflicting actions only. Approving one origin must never lock
  // the other rows, Resume, or Stop. Never repeat a mutation after a timeout.
  const runCommand = async (key: string, work: (signal: AbortSignal) => Promise<void>) => {
    const requests = commands.current;
    if (!viewId || requests.has(key) || storeState.active?.scopeId !== viewId) return;
    const exclusive = ["mode", "navigate", "reload"];
    if (exclusive.includes(key) && exclusive.some(action => requests.has(action))) return;
    const controller = new AbortController();
    requests.set(key, controller);
    setPending([...requests.keys()]);
    try {
      await work(controller.signal);
    } catch (error) {
      if (controller.signal.aborted || storeState.active?.scopeId !== viewId) return;
      const message = error instanceof Error && error.name === "TimeoutError" ? t("browser.action.timeout") :
        key === "chatTyping" ? t("browser.chatTyping.error") :
        key === "navigate" ? t("browser.navigation.failed") : key === "reload" ? t("browser.action.reloadFailed") :
          error instanceof Error ? error.message : t("errors.requestFailed");
      useApp.getState().toast(message, "bad");
      void fetchBrowserStatus().catch(() => {});
    } finally {
      if (requests.get(key) === controller) {
        requests.delete(key);
        setPending([...requests.keys()]);
      }
    }
  };

  const apply = (signal: AbortSignal, snap: BrowserSessionView) => {
    signal.throwIfAborted();
    if (snap.scopeId !== scopeId || storeState.active?.scopeId !== scopeId) throw new Error("Browser session changed.");
    setStore({ active: snap });
  };

  const setMode = (nextMode: "agent" | "takeover" | "paused") => runCommand("mode", async signal => {
    apply(signal, await postBrowserJson<BrowserSessionView>("/takeover", { scopeId, mode: nextMode }, signal));
  });

  const setChatTyping = (enabled: boolean) => runCommand("chatTyping", async signal => {
    if (!chat || chat.id !== storeState.active?.chatId) return;
    await setBrowserChatTyping(chat, enabled, signal);
  });

  const setPermission = (kind: "actions" | "resources" | "savedResources" | "savedActions", enabled: boolean) => runCommand("permission", async signal => {
    if (!active) return;
    const origin = kind === "actions" ? "" : new URL(active.currentUrl).origin;
    if (kind === "savedResources" || kind === "savedActions") {
      const current = storeState.active;
      if (!current || current.docEpoch !== docEpoch || current.currentUrl !== active.currentUrl ||
          !current.approvedOrigins.includes(origin) || current.permissionRevision !== active.permissionRevision) {
        throw new Error(t("browser.site.error"));
      }
      const permission = kind === "savedActions" ? "actions" : "resources";
      await setBrowserSitePermission({ origin, permission }, enabled, AbortSignal.any([signal, AbortSignal.timeout(12_000)]));
      if (permission === "actions") return;
      void fetchBrowserStatus().catch(() => {});
    } else {
      const updated = await postBrowserJson<BrowserSessionView>("/session-permission", {
        scopeId, origin, revision: active.permissionRevision ?? 0, kind, enabled,
      }, signal);
      apply(signal, updated);
    }
    if (kind !== "actions" && storeState.active?.scopeId === active.scopeId && storeState.active.navigationEpoch === navigationEpoch) {
      if (enabled && active.resourceOrigins?.includes(origin)) return;
      setReloadTarget(enabled ? { scopeId: active.scopeId, navigationEpoch: active.navigationEpoch } : null);
      if (enabled) setBlockedOpen(storeState.active.blockedOrigins.some(row => row.navigation));
      if (noticesRef.current) noticesRef.current.scrollTop = 0;
    }
  });

  const approveOrigin = (origin: string, remember = false) => runCommand(origin, async signal => {
    const snap = await postBrowserJson<BrowserSessionView>("/approve-origin", { scopeId, origin, ...(remember ? { remember } : {}) }, signal);
    signal.throwIfAborted();
    const latest = storeState.active;
    if (!latest || latest.scopeId !== scopeId || snap.scopeId !== scopeId || latest.navigationEpoch !== navigationEpoch) return;
    // Concurrent approvals may return out of order. Never restore an old list of permissions.
    if (latest === active) apply(signal, snap);
    else if (latest.blockedOrigins.some(row => row.origin === origin)) void fetchBrowserStatus().catch(() => {});
    setReloadTarget({ scopeId, navigationEpoch: latest.navigationEpoch });
    if (noticesRef.current) noticesRef.current.scrollTop = 0;
  });

  const reconnect = () => {
    cancelCommands();
    retryCount.current = 0;
    setConnection(n => n + 1);
    void fetchBrowserStatus().catch(() => {});
  };

  const stop = async () => {
    if (!scopeId) return;
    cancelCommands();
    try {
      await stopHostedBrowser(scopeId, true);
    } catch {
      useApp.getState().toast(t("browser.action.stopFailed"), "bad");
      if (storeState.active?.scopeId === scopeId) reconnect();
    }
  };

  const navigate = (action: BrowserNavigation, allowAsset?: string, remember = false) => runCommand(action.direction === "reload" ? "reload" : "navigate", async signal => {
    if (!scopeId || (mode !== "takeover" && action.direction !== "reload")) return;
    // The button explicitly says "Take control & reload" outside takeover.
    const controller = mode === "takeover" ? active :
      await postBrowserJson<BrowserSessionView>("/takeover", { scopeId, mode: "takeover" }, signal);
    if (!controller || controller.mode !== "takeover" || controller.currentUrl !== currentUrl || controller.docEpoch !== docEpoch) {
      throw new Error("Page changed");
    }
    if (mode !== "takeover") apply(signal, controller);
    if (allowAsset) {
      const approved = await postBrowserJson<BrowserSessionView>("/approve-origin", { scopeId, origin: allowAsset, ...(remember ? { remember } : {}) }, signal);
      apply(signal, approved);
      setReloadTarget({ scopeId, navigationEpoch: controller.navigationEpoch });
    }
    const latest = storeState.active;
    if (latest?.mode !== "takeover" || latest.modeEpoch !== controller.modeEpoch || latest.docEpoch !== docEpoch) {
      throw new Error("Page changed");
    }
    apply(signal, await postBrowserJson<BrowserSessionView>("/navigate", {
      scopeId, modeEpoch: controller.modeEpoch, docEpoch, ...action,
    }, signal));
    setReloadTarget(null);
    setBlockedOpen(null);
    if (noticesRef.current) noticesRef.current.scrollTop = 0;
  });

  const toggleMinimized = useCallback((next: boolean) => {
    if (!next && !ownsView) moveHere();
    setStore({ minimized: next });
  }, [ownsView, moveHere]);

  return {
    active,
    takeoverPending: state.takeoverPending,
    shape,
    narrow,
    ownsView,
    waits,
    reconnect,
    pending,
    streamError: state.streamError,
    busy,
    blockedOpen,
    setBlockedOpen,
    noticesRef,
    reloadSuggested: reloadTarget?.scopeId === scopeId && reloadTarget?.navigationEpoch === navigationEpoch,
    navigate,
    reloading,
    textRef,
    insertText,
    canvasRef,
    queueInput,
    touch,
    setMode,
    chatTyping: chat ? chat.browserTypingAllowed === true : undefined,
    setChatTyping,
    setPermission,
    approveOrigin,
    stop,
    sendMobileText,
    toggleMinimized,
  };
}
