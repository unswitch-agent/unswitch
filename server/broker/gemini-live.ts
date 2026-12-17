import { randomUUID } from "node:crypto";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import { isBlockedAppName, isBlockedBundleId } from "../desktop/guardrails.ts";
import { assertPinnedWsOrigin, PINNED_WS_ORIGINS } from "../security/http-gateway.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import {
  buildGeminiLiveSetupMessage,
  GEMINI_LIVE_IDLE_CLOSE_MS,
  GEMINI_LIVE_MAX_AUDIO_BASE64_BYTES,
  GEMINI_LIVE_MAX_VIDEO_BASE64_BYTES,
  GEMINI_LIVE_MIN_VIDEO_INTERVAL_MS,
  GEMINI_LIVE_MODEL,
  GEMINI_LIVE_WS_ORIGIN,
  GEMINI_LIVE_WS_PATH,
  normalizeThinkingLevel,
  parseGeminiLiveServerMessage,
  scrubGeminiLiveSecret,
  validateSelectedApps,
  type GeminiLiveFunctionDeclaration,
  type GeminiLiveFunctionResponse,
  type GeminiLiveServerEvent,
  type GeminiLiveThinkingLevel,
} from "./gemini-live-protocol.ts";
import type { HostPermissions } from "./host-permissions.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

export type {
  GeminiLiveFunctionDeclaration,
  GeminiLiveFunctionResponse,
  GeminiLiveServerEvent,
  GeminiLiveThinkingLevel,
} from "./gemini-live-protocol.ts";

const MAX_CONCURRENT_LIVE_SESSIONS = 1;
const DEFAULT_SETUP_TIMEOUT_MS = 15_000;

export interface GeminiLiveSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (ev: { code?: number; reason?: string }) => void): void;
  addEventListener(type: "error", listener: (ev: unknown) => void): void;
  removeEventListener(type: "open", listener: () => void): void;
  removeEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  removeEventListener(type: "close", listener: (ev: { code?: number; reason?: string }) => void): void;
  removeEventListener(type: "error", listener: (ev: unknown) => void): void;
}

export type GeminiLiveWsFactory = (url: string) => GeminiLiveSocket;

export interface GeminiLiveTimingOptions {
  ownerTimeoutMs?: number;
  idleCloseMs?: number;
  minVideoIntervalMs?: number;
  setupTimeoutMs?: number;
}

export interface GeminiLiveSessionParams {
  allowDelegation: boolean;
  shareResults: boolean;
  sessionId?: string;
  chatId: string;
  selectedApps: string[];
  thinkingLevel?: GeminiLiveThinkingLevel;
  voiceName?: string;
  systemInstructions?: string;
  functionDeclarations?: GeminiLiveFunctionDeclaration[];
}

async function decodeMessageData(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  if (typeof Blob !== "undefined" && data instanceof Blob) return await data.text();
  return "";
}

function openNativeWebSocket(url: string): GeminiLiveSocket {
  const ws = new WebSocket(url);
  const openMap = new WeakMap<() => void, () => void>();
  const msgMap = new WeakMap<(ev: { data: unknown }) => void, (ev: MessageEvent) => void>();
  const closeMap = new WeakMap<(ev: { code?: number; reason?: string }) => void, (ev: CloseEvent) => void>();
  const errMap = new WeakMap<(ev: unknown) => void, (ev: Event) => void>();

  return {
    get readyState() {
      return ws.readyState;
    },
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
    addEventListener(type: "open" | "message" | "close" | "error", listener: unknown) {
      if (type === "open") {
        const fn = listener as () => void;
        const wrapped = () => fn();
        openMap.set(fn, wrapped);
        ws.addEventListener("open", wrapped);
      } else if (type === "message") {
        const fn = listener as (ev: { data: unknown }) => void;
        const wrapped = (ev: MessageEvent) => fn({ data: ev.data });
        msgMap.set(fn, wrapped);
        ws.addEventListener("message", wrapped);
      } else if (type === "close") {
        const fn = listener as (ev: { code?: number; reason?: string }) => void;
        const wrapped = (ev: CloseEvent) => fn({ code: ev.code, reason: ev.reason });
        closeMap.set(fn, wrapped);
        ws.addEventListener("close", wrapped);
      } else {
        const fn = listener as (ev: unknown) => void;
        const wrapped = (ev: Event) => fn(ev);
        errMap.set(fn, wrapped);
        ws.addEventListener("error", wrapped);
      }
    },
    removeEventListener(type: "open" | "message" | "close" | "error", listener: unknown) {
      if (type === "open") {
        const wrapped = openMap.get(listener as () => void);
        if (wrapped) ws.removeEventListener("open", wrapped);
      } else if (type === "message") {
        const wrapped = msgMap.get(listener as (ev: { data: unknown }) => void);
        if (wrapped) ws.removeEventListener("message", wrapped);
      } else if (type === "close") {
        const wrapped = closeMap.get(listener as (ev: { code?: number; reason?: string }) => void);
        if (wrapped) ws.removeEventListener("close", wrapped);
      } else {
        const wrapped = errMap.get(listener as (ev: unknown) => void);
        if (wrapped) ws.removeEventListener("error", wrapped);
      }
    },
  };
}

interface ActiveLiveSession {
  allowDelegation: boolean;
  ownerValid: () => boolean;
  cancelSetup?: () => void;
  sessionId: string;
  chatId: string;
  selectedApps: string[];
  selectedAppsLower: Set<string>;
  thinkingLevel: GeminiLiveThinkingLevel;
  voiceName?: string;
  systemInstructions?: string;
  functionDeclarations?: GeminiLiveFunctionDeclaration[];
  apiKey: string;
  emit: (event: GeminiLiveServerEvent) => void;
  socket: GeminiLiveSocket | null;
  setupComplete: boolean;
  paused: boolean;
  approvalPaused: boolean;
  idleClosed: boolean;
  reconnecting: boolean;
  closed: boolean;
  resumptionHandle?: string;
  // Provider idle timeout only. Browser presence is independently verified by the signed owner lease.
  lastProviderActivityAt: number;
  lastVideoSentAt: number;
  inFlightToolIds: Set<string>;
  cancelledToolIds: Set<string>;
  idleTimer?: NodeJS.Timeout;
  reconnectPromise: Promise<void> | null;
  finish: (err?: Error) => void;
}

export interface GeminiLiveManagerDeps {
  vault: EncryptedVaultStore;
  hostPermissions: HostPermissions;
  wsFactory?: GeminiLiveWsFactory;
  timing?: GeminiLiveTimingOptions;
}

export class GeminiLiveManager {
  private readonly sessions = new Map<string, ActiveLiveSession>();
  private hostConfirming = false;
  private readonly wsFactory: GeminiLiveWsFactory;
  private readonly idleCloseMs: number;
  private readonly minVideoIntervalMs: number;
  private readonly setupTimeoutMs: number;

  constructor(private readonly deps: GeminiLiveManagerDeps) {
    const isTest = process.env.NODE_ENV === "test";
    if (!isTest && (deps.wsFactory !== undefined || deps.timing !== undefined)) {
      throw new Error("GeminiLiveManager test hooks are only allowed when NODE_ENV is test.");
    }
    this.wsFactory = deps.wsFactory ?? openNativeWebSocket;
    this.idleCloseMs = isTest && deps.timing?.idleCloseMs !== undefined
      ? Math.max(50, deps.timing.idleCloseMs)
      : GEMINI_LIVE_IDLE_CLOSE_MS;
    this.minVideoIntervalMs = isTest && deps.timing?.minVideoIntervalMs !== undefined
      ? Math.max(10, deps.timing.minVideoIntervalMs)
      : GEMINI_LIVE_MIN_VIDEO_INTERVAL_MS;
    this.setupTimeoutMs = isTest && deps.timing?.setupTimeoutMs !== undefined
      ? Math.max(50, deps.timing.setupTimeoutMs)
      : DEFAULT_SETUP_TIMEOUT_MS;
  }

  async status(): Promise<{
    available: boolean;
    hostEnabled: boolean;
    hasGoogleKey: boolean;
    model: string;
    activeSessionCount: number;
    activeChatIds: string[];
  }> {
    const hostEnabled = this.hostEnabled();
    const key = await this.readGoogleApiKey().catch(() => null);
    const hasGoogleKey = Boolean(key);
    return {
      available: hostEnabled && hasGoogleKey,
      hostEnabled,
      hasGoogleKey,
      model: GEMINI_LIVE_MODEL,
      activeSessionCount: this.sessions.size,
      activeChatIds: [...new Set([...this.sessions.values()].map((s) => s.chatId))],
    };
  }

  private async readGoogleApiKey(): Promise<string | null> {
    if (this.deps.vault.locked) return null;
    const stored = await this.deps.vault.read("google");
    if (!stored || stored.type !== "api_key") return null;
    const trimmed = stored.key?.trim() ?? "";
    return trimmed ? trimmed : null;
  }

  private hostEnabled(): boolean {
    const host = this.deps.hostPermissions;
    return (detectHostPlatform() !== "linux" || !!this.deps.wsFactory) &&
      host.desktopEnabled && host.desktopPolicy.fullControl && host.desktopPolicy.liveStreaming;
  }

  private assertHostAllowed(): void {
    if (!this.hostEnabled()) {
      throw new Error("Live Desktop streaming is turned off or paused in host permissions.");
    }
  }

  desktopScope(chatId: string): { sessionId: string; selectedApps: readonly string[]; paused: boolean } | undefined {
    for (const session of this.sessions.values()) {
      if (session.chatId !== chatId || session.closed) continue;
      return {
        sessionId: session.sessionId,
        selectedApps: session.selectedApps,
        paused: this.mediaUnavailable(session) !== undefined,
      };
    }
    return undefined;
  }

  // Never queue media over a reconnect or across a pause/approval boundary. Keep the final
  // authorization, frame interval check and socket write together in one synchronous turn.
  private mediaUnavailable(session: ActiveLiveSession): string | undefined {
    if (this.hostConfirming) return "approval_paused";
    if (!this.hostEnabled() || !session.ownerValid()) return "disabled";
    if (session.approvalPaused) return "approval_paused";
    if (session.paused) return "paused";
    if (session.closed || session.idleClosed || !session.setupComplete || session.socket?.readyState !== 1) return "reconnecting";
    return undefined;
  }

  async runSession(
    params: GeminiLiveSessionParams,
    emitEvent: (event: GeminiLiveServerEvent) => void,
    signal: AbortSignal,
    ownerValid: () => boolean,
  ): Promise<{ sessionId: string; reason: string }> {
    this.assertHostAllowed();
    const chatId = String(params.chatId ?? "").trim();
    if (!chatId || chatId.length > 120) {
      throw new Error("A valid chatId is required for Live Desktop.");
    }
    const apiKey = await this.readGoogleApiKey();
    if (!apiKey) {
      throw new Error("Connect a Google Gemini API key in Settings before starting Live Desktop streaming.");
    }
    const selectedApps = validateSelectedApps(params.selectedApps, this.deps.hostPermissions.desktopPolicy.blocked);
    const thinkingLevel = normalizeThinkingLevel(params.thinkingLevel);

    if (!ownerValid()) throw new Error("Live Desktop owner disconnected.");
    if (this.sessions.size >= MAX_CONCURRENT_LIVE_SESSIONS) {
      throw new Error("Too many active Live Desktop sessions. Stop the current session first.");
    }

    const sessionId =
      typeof params.sessionId === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(params.sessionId)
        ? params.sessionId
        : `glive_${randomUUID()}`;
    if (this.sessions.has(sessionId)) {
      throw new Error("Duplicate Live Desktop session ID.");
    }

    let resolveDone!: (value: { sessionId: string; reason: string }) => void;
    let rejectDone!: (err: Error) => void;
    const donePromise = new Promise<{ sessionId: string; reason: string }>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const session: ActiveLiveSession = {
      ownerValid,
      allowDelegation: params.allowDelegation,
      sessionId,
      chatId,
      selectedApps,
      selectedAppsLower: new Set(selectedApps.map((a) => a.toLowerCase())),
      thinkingLevel,
      voiceName: params.voiceName,
      systemInstructions: params.systemInstructions,
      functionDeclarations: params.functionDeclarations,
      apiKey,
      emit: emitEvent,
      socket: null,
      setupComplete: false,
      paused: false,
      approvalPaused: false,
      idleClosed: false,
      reconnecting: false,
      closed: false,
      lastProviderActivityAt: Date.now(),
      lastVideoSentAt: 0,
      inFlightToolIds: new Set(),
      cancelledToolIds: new Set(),
      reconnectPromise: null,
      finish: (err?: Error) => {
        if (err) rejectDone(err);
        else resolveDone({ sessionId, reason: "closed" });
      },
    };
    this.sessions.set(sessionId, session);

    const onAbort = () => this.closeSession(session, "aborted");
    if (signal.aborted) {
      this.closeSession(session, "aborted");
      return donePromise;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      await this.connectSocket(session, false);
      if (!session.closed) this.startIdleMonitor(session);
      return await donePromise;
    } catch (err) {
      const safeErr = new Error(
        scrubGeminiLiveSecret(err instanceof Error ? err.message : String(err), apiKey),
      );
      this.closeSession(session, "error", safeErr);
      return await donePromise;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async connectSocket(session: ActiveLiveSession, isReconnect: boolean): Promise<void> {
    if (session.closed) return;
    this.assertHostAllowed();
    await authorizeProviderSend();
    if (session.closed) return;
    if (!session.ownerValid()) throw new Error("Live Desktop owner disconnected.");
    this.assertHostAllowed();

    const rawUrl = `${GEMINI_LIVE_WS_ORIGIN}${GEMINI_LIVE_WS_PATH}?key=${encodeURIComponent(session.apiKey)}`;
    const pinned = assertPinnedWsOrigin(rawUrl, PINNED_WS_ORIGINS["gemini-live"]);
    session.emit({
      kind: "state",
      sessionId: session.sessionId,
      state: isReconnect ? "reconnecting" : "connecting",
      paused: session.paused,
      approvalPaused: session.approvalPaused,
      resumed: Boolean(isReconnect && session.resumptionHandle),
    });

    const ws = this.wsFactory(pinned.href);
    session.socket = ws;
    session.setupComplete = false;
    session.idleClosed = false;

    const setupPayload = JSON.stringify(
      buildGeminiLiveSetupMessage({
        allowDelegation: session.allowDelegation,
        selectedApps: session.selectedApps,
        thinkingLevel: session.thinkingLevel,
        voiceName: session.voiceName,
        systemInstructions: session.systemInstructions,
        functionDeclarations: session.functionDeclarations,
        resumptionHandle: session.resumptionHandle,
        windows: detectHostPlatform() === "win32",
      }),
    );

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close(1000, "setup_timeout");
        } catch {
          // Best-effort close on timeout.
        }
        reject(new Error("Timed out waiting for Gemini Live setupComplete."));
      }, this.setupTimeoutMs);

      const finishSetup = (err?: Error) => {
        if (settled) return;
        settled = true;
        session.cancelSetup = undefined;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      session.cancelSetup = () => finishSetup(new Error("Live Desktop session closed."));
      ws.addEventListener("open", () => {
        if (session.closed || session.socket !== ws) return;
        if (!session.ownerValid()) return this.closeSession(session, "owner_disconnected");
        try {
          ws.send(setupPayload);
          session.lastProviderActivityAt = Date.now();
        } catch (err) {
          finishSetup(new Error(scrubGeminiLiveSecret(err instanceof Error ? err.message : String(err), session.apiKey)));
        }
      });

      ws.addEventListener("message", (ev) => {
        if (session.closed || session.socket !== ws) return;
        void decodeMessageData(ev.data).then((text) => {
          if (session.closed || session.socket !== ws || !text) return;
          if (!session.ownerValid()) return this.closeSession(session, "owner_disconnected");
          const parsed = parseGeminiLiveServerMessage(text, session.sessionId);
          if (parsed.resumptionHandle) session.resumptionHandle = parsed.resumptionHandle;
          for (const event of parsed.events) {
            if (event.kind === "setupComplete") {
              session.setupComplete = true;
              session.lastProviderActivityAt = Date.now();
              session.emit(event);
              session.emit({
                kind: "state",
                sessionId: session.sessionId,
                state: session.paused || session.approvalPaused || this.hostConfirming ? "paused" : "live",
                paused: session.paused,
                approvalPaused: session.approvalPaused || this.hostConfirming,
                resumed: Boolean(isReconnect && session.resumptionHandle),
              });
              finishSetup();
              continue;
            }
            if (event.kind === "toolCall") {
              if (this.mediaUnavailable(session)) continue;
              for (const call of event.functionCalls) session.inFlightToolIds.add(call.id);
            } else if (event.kind === "toolCallCancellation") {
              for (const id of event.ids) {
                session.inFlightToolIds.delete(id);
                session.cancelledToolIds.add(id);
              }
            }
            session.emit(event);
            if (event.kind === "goAway" && !session.reconnecting && !session.closed) {
              void this.reconnectSession(session, "go_away");
            }
          }
        });
      });

      ws.addEventListener("error", (ev) => {
        if (session.socket !== ws) return;
        const rawMsg =
          ev && typeof ev === "object" && "message" in ev && typeof (ev as { message?: unknown }).message === "string"
            ? (ev as { message: string }).message
            : "Gemini Live WebSocket error.";
        const safeMsg = scrubGeminiLiveSecret(rawMsg, session.apiKey);
        if (!settled) finishSetup(new Error(safeMsg));
        else if (!session.closed && !session.idleClosed && !session.reconnecting) {
          session.emit({ kind: "error", sessionId: session.sessionId, message: safeMsg });
        }
      });

      ws.addEventListener("close", (ev) => {
        if (session.socket !== ws) return;
        session.socket = null;
        session.setupComplete = false;
        const safeReason = scrubGeminiLiveSecret(ev.reason || `code_${ev.code ?? 1000}`, session.apiKey);
        if (!settled) {
          finishSetup(new Error(`Gemini Live closed before setup completed (${safeReason}).`));
          return;
        }
        if (session.closed || session.idleClosed || session.reconnecting) return;
        if (session.resumptionHandle && ev.code !== 1000) {
          void this.reconnectSession(session, `socket_closed:${safeReason}`);
          return;
        }
        this.closeSession(session, safeReason);
      });
    });
  }

  private async reconnectSession(session: ActiveLiveSession, reason: string): Promise<void> {
    if (session.closed) return;
    if (session.reconnectPromise) return session.reconnectPromise;
    session.reconnecting = true;
    const prevSocket = session.socket;
    session.socket = null;
    session.setupComplete = false;
    if (prevSocket && prevSocket.readyState === 1) {
      try {
        prevSocket.close(1000, reason.slice(0, 80));
      } catch {
        // Ignore close errors while rotating to resumed socket.
      }
    }
    session.reconnectPromise = this.connectSocket(session, true)
      .catch((err) => {
        const safeMsg = scrubGeminiLiveSecret(err instanceof Error ? err.message : String(err), session.apiKey);
        session.emit({ kind: "error", sessionId: session.sessionId, message: safeMsg });
        this.closeSession(session, "reconnect_failed");
      })
      .finally(() => {
        session.reconnecting = false;
        session.reconnectPromise = null;
      });
    return session.reconnectPromise;
  }

  private startIdleMonitor(session: ActiveLiveSession): void {
    const checkInterval = Math.max(25, Math.min(5_000, Math.floor(this.idleCloseMs / 3)));
    session.idleTimer = setInterval(() => {
      if (session.closed || session.idleClosed || !session.socket) return;
      if (Date.now() - session.lastProviderActivityAt < this.idleCloseMs) return;
      session.idleClosed = true;
      session.paused = true;
      const ws = session.socket;
      session.socket = null;
      session.setupComplete = false;
      if (ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
          ws.close(1000, "idle_pause");
        } catch {
          // Best-effort flush and close before idle timeout.
        }
      }
      session.emit({
        kind: "state",
        sessionId: session.sessionId,
        state: "paused",
        reason: "idle_timeout",
        paused: true,
        approvalPaused: session.approvalPaused,
      });
    }, checkInterval);
    session.idleTimer.unref?.();
  }

  private getSessionOrThrow(sessionId: string): ActiveLiveSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) throw new Error("Live Desktop session is not active.");
    return session;
  }

  private async ensureLiveSocket(session: ActiveLiveSession): Promise<GeminiLiveSocket | null> {
    if (session.closed) return null;
    this.assertHostAllowed();
    if (session.idleClosed && !session.paused && !session.approvalPaused) {
      await this.reconnectSession(session, "resume_after_idle");
    } else if (session.reconnectPromise) {
      await session.reconnectPromise;
    }
    if (this.mediaUnavailable(session)) return null;
    return session.socket;
  }

  async sendAudio(
    sessionId: string,
    input: { dataBase64: string; mimeType?: string },
  ): Promise<{ accepted: boolean; reason?: string }> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) return { accepted: false, reason: "closed" };
    const reason = this.mediaUnavailable(session);
    if (reason || !session.socket) return { accepted: false, reason: reason ?? "reconnecting" };
    if (typeof input.dataBase64 !== "string" || !input.dataBase64) throw new Error("Audio chunk data is required.");
    if (Buffer.byteLength(input.dataBase64, "utf8") > GEMINI_LIVE_MAX_AUDIO_BASE64_BYTES) {
      throw new Error("Audio chunk exceeds maximum size.");
    }
    const mimeType = typeof input.mimeType === "string" && input.mimeType.trim() ? input.mimeType.trim() : "audio/pcm;rate=16000";
    if (mimeType.toLowerCase() !== "audio/pcm;rate=16000") throw new Error("Live Desktop audio must be 16 kHz PCM.");
    try {
      session.socket.send(JSON.stringify({ realtimeInput: { audio: { data: input.dataBase64, mimeType } } }));
    } catch {
      // Socket transitioned out of OPEN mid-write; let the close handler reconnect without failing the HTTP route.
      return { accepted: false, reason: "reconnecting" };
    }
    session.lastProviderActivityAt = Date.now();
    return { accepted: true };
  }

  async sendVideoFrame(
    sessionId: string,
    input: { dataBase64: string; mimeType?: string; app: string; bundleId?: string; redacted: boolean; prePostVerified: boolean },
  ): Promise<{ accepted: boolean; reason?: string }> {
    const session = this.getSessionOrThrow(sessionId);
    const reason = this.mediaUnavailable(session);
    if (reason || !session.socket) return { accepted: false, reason: reason ?? "reconnecting" };
    if (input.redacted !== true || input.prePostVerified !== true) {
      throw new Error("Broker refused unredacted or unverified Live Desktop video frame.");
    }
    const app = String(input.app ?? "").trim();
    const extraBlocked = this.deps.hostPermissions.desktopPolicy.blocked;
    if (
      !app ||
      !session.selectedAppsLower.has(app.toLowerCase()) ||
      isBlockedAppName(app, extraBlocked) ||
      isBlockedBundleId(app, extraBlocked) ||
      (input.bundleId && (isBlockedBundleId(input.bundleId, extraBlocked) || isBlockedAppName(input.bundleId, extraBlocked)))
    ) {
      return { accepted: false, reason: "app_not_allowed" };
    }
    const mimeType = typeof input.mimeType === "string" && input.mimeType.trim() ? input.mimeType.trim() : "image/jpeg";
    if (mimeType !== "image/jpeg") throw new Error("Live Desktop video frames must be image/jpeg.");
    if (typeof input.dataBase64 !== "string" || !input.dataBase64) throw new Error("Video frame data is required.");
    if (Buffer.byteLength(input.dataBase64, "utf8") > GEMINI_LIVE_MAX_VIDEO_BASE64_BYTES) {
      throw new Error("Video frame exceeds maximum size.");
    }
    const now = Date.now();
    if (session.lastVideoSentAt > 0 && now - session.lastVideoSentAt < this.minVideoIntervalMs) {
      return { accepted: false, reason: "rate_limited" };
    }
    try {
      session.socket.send(JSON.stringify({ realtimeInput: { video: { data: input.dataBase64, mimeType } } }));
    } catch {
      // Socket transitioned out of OPEN mid-write; treat as reconnecting rather than an unhandled error.
      return { accepted: false, reason: "reconnecting" };
    }
    session.lastVideoSentAt = now;
    session.lastProviderActivityAt = now;
    return { accepted: true };
  }

  async sendToolResponse(
    sessionId: string,
    functionResponses: readonly GeminiLiveFunctionResponse[],
  ): Promise<{ sentIds: string[]; skippedCancelledIds: string[] }> {
    const session = this.getSessionOrThrow(sessionId);
    this.assertHostAllowed();
    const sentIds: string[] = [];
    const skippedCancelledIds: string[] = [];
    const toSend: GeminiLiveFunctionResponse[] = [];
    const ws = await this.ensureLiveSocket(session);
    for (const item of functionResponses) {
      if (session.cancelledToolIds.has(item.id)) {
        skippedCancelledIds.push(item.id);
        continue;
      }
      if (!ws || ws !== session.socket || this.mediaUnavailable(session) || !session.inFlightToolIds.delete(item.id)) continue;
      sentIds.push(item.id);
      toSend.push(session.thinkingLevel === "minimal" ? item : { id: item.id, name: item.name, response: item.response });
    }
    if (ws && toSend.length > 0) {
      ws.send(JSON.stringify({ toolResponse: { functionResponses: toSend } }));
      session.lastProviderActivityAt = Date.now();
    }
    return { sentIds, skippedCancelledIds };
  }

  async sendClientContent(sessionId: string, input: { text: string; turnComplete?: boolean }): Promise<{ accepted: boolean }> {
    const session = this.getSessionOrThrow(sessionId);
    this.assertHostAllowed();
    const text = String(input.text ?? "").trim();
    if (!text) return { accepted: false };
    const ws = await this.ensureLiveSocket(session);
    if (!ws || ws !== session.socket || this.mediaUnavailable(session)) return { accepted: false };
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: text.slice(0, 8_000) }] }],
          turnComplete: input.turnComplete !== false,
        },
      }),
    );
    session.lastProviderActivityAt = Date.now();
    return { accepted: true };
  }

  // Host prompts temporarily disable desktop authority. This hold is independent
  // of both user pause and the runtime's commit card and cannot be lifted by RPC.
  setHostConfirming(pending: boolean): void {
    if (this.hostConfirming === pending) return;
    this.hostConfirming = pending;
    for (const session of this.sessions.values()) {
      if (!session.setupComplete || session.closed) continue;
      if (pending && !session.paused && !session.approvalPaused) this.endAudio(session);
      session.emit({
        kind: "state", sessionId: session.sessionId,
        state: pending || session.paused || session.approvalPaused ? "paused" : "live",
        paused: session.paused, approvalPaused: session.approvalPaused || pending,
        ...(pending ? { reason: "host_confirmation" } : {}),
      });
    }
  }

  private endAudio(session: ActiveLiveSession): void {
    if (session.socket?.readyState !== 1) return;
    try {
      session.socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      session.lastProviderActivityAt = Date.now();
    } catch {
      // Socket may already be closing.
    }
  }

  async setPaused(
    sessionId: string,
    input: { paused?: boolean; approvalPaused?: boolean; reason?: string },
  ): Promise<{ paused: boolean; approvalPaused: boolean }> {
    const session = this.getSessionOrThrow(sessionId);
    const wasPaused = session.paused || session.approvalPaused || this.hostConfirming;
    if (typeof input.paused === "boolean") session.paused = input.paused;
    if (typeof input.approvalPaused === "boolean") session.approvalPaused = input.approvalPaused;
    const isPaused = session.paused || session.approvalPaused || this.hostConfirming;

    if (!wasPaused && isPaused) {
      this.endAudio(session);
      session.emit({
        kind: "state",
        sessionId: session.sessionId,
        state: "paused",
        reason: input.reason ?? (session.approvalPaused ? "approval_pending" : "user_paused"),
        paused: session.paused,
        approvalPaused: session.approvalPaused,
      });
    } else if (wasPaused && !isPaused) {
      if (session.idleClosed) {
        await this.reconnectSession(session, "resume");
      } else {
        session.emit({
          kind: "state",
          sessionId: session.sessionId,
          state: "live",
          paused: false,
          approvalPaused: false,
        });
      }
    }
    return { paused: session.paused, approvalPaused: session.approvalPaused || this.hostConfirming };
  }

  stop(sessionId: string, reason = "stopped"): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.closeSession(session, reason);
    return true;
  }

  stopAll(reason = "stopped"): number {
    let stopped = 0;
    for (const session of this.sessions.values()) {
      this.closeSession(session, reason);
      stopped++;
    }
    return stopped;
  }

  private closeSession(session: ActiveLiveSession, reason: string, err?: Error): void {
    if (session.closed) return;
    session.closed = true;
    session.cancelSetup?.();
    if (session.idleTimer) {
      clearInterval(session.idleTimer);
      session.idleTimer = undefined;
    }
    this.sessions.delete(session.sessionId);
    const ws = session.socket;
    session.socket = null;
    session.setupComplete = false;
    if (ws && ws.readyState <= 1) {
      try {
        ws.close(1000, reason.slice(0, 80));
      } catch {
        // Ignore close errors during teardown.
      }
    }
    session.emit({
      kind: "state",
      sessionId: session.sessionId,
      state: "closed",
      reason,
      paused: false,
      approvalPaused: false,
    });
    session.finish(err);
  }
}
