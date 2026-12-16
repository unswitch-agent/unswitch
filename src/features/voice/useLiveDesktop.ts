// Stateful hook managing experimental Live Desktop streaming (gemini-live-1) inside Voice Mode.
// Handles SSE events, 24 kHz PCM playback, 16 kHz mic streaming (local detection only during playback),
// dedicated selected-app consent dialog, and local-only approval decisions.

import { subscribeLiveDesktopEvent } from "@/lib/events";
import { currentLiveOwner, onLiveOwnerLost } from "@/lib/live-owner";
import { useLiveTranscript } from "@/lib/live-transcripts";
import { decodePcm16ToFloat32 } from "@shared/pcm16";
import type { LiveDesktopStateSnapshot, LiveDesktopStreamEvent } from "@shared/types";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  decideLiveDesktopApproval,
  getLiveDesktopApps,
  getLiveDesktopStatus,
  heartbeatLiveDesktop,
  pauseLiveDesktop,
  resumeLiveDesktop,
  sendLiveDesktopAudio,
  setLiveDesktopHold,
  startLiveDesktop,
  stopLiveDesktop,
  type LiveDesktopAppOption,
} from "./liveDesktopApi";
import { MicCapture } from "./capture";
import { LiveDesktopAudio } from "./liveDesktopAudio";
import { LivePlaybackGuard } from "./livePlaybackGuard";

const IDLE_SNAPSHOT = (chatId: string): LiveDesktopStateSnapshot => ({
  chatId,
  sessionId: null,
  mediaGeneration: 0,
  phase: "idle",
  model: "models/gemini-live-1",
  selectedApps: [],
  paused: false,
  approvalPaused: false,
  thinkingLevel: "low",
  pendingApproval: null,
});

function liveMediaAllowed(state: LiveDesktopStateSnapshot) {
  return state.phase === "live" && !state.paused && !state.approvalPaused && !state.pendingApproval;
}

export interface UseLiveDesktopOptions {
  muted: boolean;
  hasStandardApproval: boolean;
  ensureChatId?: () => Promise<string | null>;
  onActiveChange?: (active: boolean) => void;
}

export function useLiveDesktop(chatId: string | null, opts: UseLiveDesktopOptions) {
  const [available, setAvailable] = useState(false);
  const [blockedReason, setBlockedReason] = useState<string | undefined>(undefined);
  const [permissionWarning, setPermissionWarning] = useState<string | undefined>(undefined);
  const [session, setSnapshot] = useState<LiveDesktopStateSnapshot>(() => IDLE_SNAPSHOT(chatId ?? ""));
  const sessionRef = useRef(session);
  const starting = useRef<AbortController | null>(null);
  const retired = useRef<string | null>(null);
  const [stalledSession, setStalledSession] = useState<string | null>(null);
  const [micGeneration, setMicGeneration] = useState(0);
  const [suspending, setSuspending] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const [apps, setApps] = useState<LiveDesktopAppOption[]>([]);
  const [loadingApps, setLoadingApps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const transcript = useLiveTranscript(session.chatId, session.historyId);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const nextPlayTimeRef = useRef(0);
  const activeSourcesRef = useRef(new Set<AudioBufferSourceNode>());
  const micRef = useRef<{ capture: MicCapture; stream: LiveDesktopAudio; guard: LivePlaybackGuard } | null>(null);
  const outputTurnOpen = useRef(false);
  const suppressOutput = useRef(false);
  const holdSequence = useRef(0);
  const standardApproval = useRef(opts.hasStandardApproval);
  standardApproval.current = opts.hasStandardApproval;
  const suspendingRef = useRef(false);

  const active =
    session.phase === "connecting" ||
    session.phase === "live" ||
    session.phase === "paused" ||
    session.phase === "reconnecting";

  const onActiveChangeRef = useRef(opts.onActiveChange);
  onActiveChangeRef.current = opts.onActiveChange;
  const ensureChatIdRef = useRef(opts.ensureChatId);
  ensureChatIdRef.current = opts.ensureChatId;

  useLayoutEffect(() => {
    onActiveChangeRef.current?.(active);
  }, [active]);

  const stopPlayback = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // Already ended.
      }
    }
    activeSourcesRef.current.clear();
    nextPlayTimeRef.current = 0;
    micRef.current?.guard.clearCandidate();
    setSpeaking(false);
  }, []);

  const interrupt = useCallback(() => {
    if (!activeSourcesRef.current.size || !liveMediaAllowed(sessionRef.current) || standardApproval.current || suspendingRef.current) return false;
    // The model may have already completed its turn while local playback was still queued.
    suppressOutput.current = outputTurnOpen.current;
    stopPlayback();
    // Mute and approvals remove the capture entirely. Interrupting never reopens it.
    micRef.current?.capture.setListening(true);
    return true;
  }, [stopPlayback]);

  const stopMic = useCallback(() => {
    micRef.current?.capture.stop();
    micRef.current?.stream.reset();
    micRef.current = null;
  }, []);

  const setSession = useCallback((next: LiveDesktopStateSnapshot) => {
    const replaced = next.sessionId !== sessionRef.current.sessionId;
    if (replaced || sessionRef.current.mediaGeneration !== next.mediaGeneration || !liveMediaAllowed(next)) {
      suppressOutput.current = false;
      outputTurnOpen.current = false;
      // A pause and resume can arrive in one React batch. Never reuse the pre-pause capture.
      if (micRef.current) setMicGeneration((n) => n + 1);
      stopMic();
      stopPlayback();
    }
    if (replaced) {
      setStalledSession(null);
      if (next.sessionId) setError(null);
    }
    if (next.lastActivity && !next.lastActivity.issue && next.lastActivity.at !== sessionRef.current.lastActivity?.at) setError(null);
    sessionRef.current = next;
    setSnapshot(next);
  }, [stopMic, stopPlayback]);

  const ensureAudioContext = useCallback((): AudioContext | null => {
    if (typeof window === "undefined" || typeof AudioContext === "undefined") return null;
    if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
      audioCtxRef.current = new AudioContext();
    }
    if (audioCtxRef.current.state === "suspended") {
      void audioCtxRef.current.resume().catch(() => undefined);
    }
    return audioCtxRef.current;
  }, []);

  const playPcm24k = useCallback(
    (base64: string) => {
      const ctx = ensureAudioContext();
      if (!ctx) return;
      try {
        const samples = decodePcm16ToFloat32(base64);
        if (samples.length === 0) return;
        const buf = ctx.createBuffer(1, samples.length, 24_000);
        buf.copyToChannel(samples, 0);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        const at = Math.max(ctx.currentTime + 0.02, nextPlayTimeRef.current);
        src.onended = () => {
          if (activeSourcesRef.current.delete(src) && activeSourcesRef.current.size === 0) {
            setSpeaking(false);
            micRef.current?.guard.clearCandidate();
            micRef.current?.capture.setListening(true);
          }
        };
        src.start(at);
        outputTurnOpen.current = true;
        nextPlayTimeRef.current = at + buf.duration;
        // The worklet's speaker reference is local only. No ordinary mic input while speaking.
        micRef.current?.capture.monitorPlayback(src);
        if (activeSourcesRef.current.size === 0) {
          setSpeaking(true);
          const outputLatency = Number.isFinite(ctx.outputLatency) ? Math.max(0, ctx.outputLatency) : 0;
          micRef.current?.stream.measure("audio", (at - ctx.currentTime + outputLatency) * 1_000);
          micRef.current?.stream.reset(true);
        }
        activeSourcesRef.current.add(src);
      } catch {
        // Ignore malformed PCM frames.
      }
    },
    [ensureAudioContext],
  );

  // Query Live Desktop availability immediately (including on brand-new chats before first turn).
  useEffect(() => {
    const abort = new AbortController();
    void getLiveDesktopStatus(chatId, abort.signal)
      .then((res) => {
        if (abort.signal.aborted) return;
        setAvailable(res?.available === true);
        setBlockedReason(res?.blockedReason);
        setPermissionWarning(res?.permissionWarning);
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        setAvailable(false);
      });
    return () => abort.abort();
  }, [chatId]);

  useEffect(() => onLiveOwnerLost(() => {
    starting.current?.abort();
    setSession(IDLE_SNAPSHOT(sessionRef.current.chatId));
  }), [setSession]);

  // Subscribe to live.desktop SSE events for the active chat.
  useEffect(() => {
    if (!chatId) return;
    return subscribeLiveDesktopEvent((event: LiveDesktopStreamEvent) => {
      if (event.kind === "state") {
        if (event.state.chatId !== chatId || !currentLiveOwner() ||
            (event.state.sessionId && event.state.sessionId === retired.current)) return;
        setSession(event.state);
        return;
      }
      const current = sessionRef.current;
      if (event.chatId !== chatId || current.chatId !== chatId || event.sessionId !== current.sessionId) return;
      if (event.kind === "interrupted" || (current.thinkingLevel === "minimal"
        ? event.kind === "turnComplete" : event.kind === "interactionStatus" && event.status === "IDLE")) {
        outputTurnOpen.current = false;
        suppressOutput.current = false;
      }
      if (event.kind === "audio") {
        if (!suppressOutput.current && liveMediaAllowed(current) && !standardApproval.current && !suspendingRef.current) {
          playPcm24k(event.data);
        }
      } else if (event.kind === "action") {
        micRef.current?.stream.measure("action");
      } else if (event.kind === "interrupted") {
        stopPlayback();
        micRef.current?.capture.setListening(true);
      } else if (event.kind === "error") {
        setError(event.message);
      }
    });
  }, [chatId, playPcm24k, stopPlayback, setSession]);

  const suspendLive = useCallback(async (stop: boolean) => {
    const original = sessionRef.current;
    if (!chatId || original.chatId !== chatId || !original.sessionId) return;
    suspendingRef.current = true;
    setSuspending(true);
    setBusy(true);
    stopMic();
    stopPlayback();
    try {
      const res = stop
        ? await stopLiveDesktop(chatId, original.sessionId)
        : await pauseLiveDesktop(chatId, original.sessionId);
      if (res?.state && sessionRef.current === original) setSession(res.state);
    } catch (err) {
      // A failed pause or stop must never turn capture back on automatically.
      if (sessionRef.current.sessionId === original.sessionId) {
        retired.current = original.sessionId;
        setSession(IDLE_SNAPSHOT(chatId));
      }
      setError(err instanceof Error ? err.message : "Could not pause Live Desktop.");
    } finally {
      suspendingRef.current = false;
      setSuspending(false);
      setBusy(false);
    }
  }, [chatId, setSession, stopMic, stopPlayback]);

  const sessionId = session.sessionId;
  // Independent of microphone silence, mute, provider reconnects and pending approvals.
  // The broker expires the session even if the page crashes or this request never arrives.
  useEffect(() => {
    if (!sessionId || !chatId) return;
    if (session.chatId !== chatId) {
      retired.current = sessionId;
      setSession(IDLE_SNAPSHOT(chatId));
      void stopLiveDesktop(session.chatId, sessionId, "chat_changed").catch(() => undefined);
      return;
    }
    const abort = new AbortController();
    let sending = false;
    const timer = window.setInterval(() => {
      if (sending || sessionRef.current.sessionId !== sessionId) return;
      sending = true;
      void heartbeatLiveDesktop(chatId, sessionId, AbortSignal.any([abort.signal, AbortSignal.timeout(4_000)]))
        .catch(() => {
          if (abort.signal.aborted || sessionRef.current.sessionId !== sessionId) return;
          retired.current = sessionId;
          starting.current?.abort();
          setSession(IDLE_SNAPSHOT(chatId));
          void stopLiveDesktop(chatId, sessionId, "owner_disconnected").catch(() => undefined);
        })
        .finally(() => { sending = false; });
    }, 3_000);
    return () => {
      abort.abort();
      window.clearInterval(timer);
    };
  }, [chatId, session.chatId, sessionId, setSession]);
  const mediaGeneration = session.mediaGeneration;
  const audioStalled = Boolean(sessionId && sessionId === stalledSession);
  const shouldStreamMic = session.chatId === chatId && liveMediaAllowed(session) &&
    !opts.muted && !opts.hasStandardApproval && !suspending && !audioStalled;

  useLayoutEffect(() => {
    if (opts.hasStandardApproval) stopPlayback();
    if (!shouldStreamMic || !chatId || !sessionId) return;
    const ctx = ensureAudioContext();
    if (!ctx) return;
    const stream = new LiveDesktopAudio({
      send: (data, signal) => sendLiveDesktopAudio(chatId, sessionId, mediaGeneration, data, signal),
      hold: (held) => {
        holdSequence.current = Math.max(Date.now(), holdSequence.current + 1);
        void setLiveDesktopHold(chatId, sessionId, mediaGeneration, held, holdSequence.current).catch(() => undefined);
      },
      stalled: (reason) => {
        console.warn(`[live-desktop] pausing microphone after sustained audio outage (${reason ?? "unknown"})`);
        setStalledSession(sessionId);
        void suspendLive(false);
      },
    });
    const guard = new LivePlaybackGuard();
    const capture = new MicCapture(ctx, {
      onSamples: (samples) => {
        if (activeSourcesRef.current.size === 0) stream.push(guard.filterTail(samples));
      },
      onPlaybackSamples: (samples, speaker) => {
        if (!activeSourcesRef.current.size || micRef.current?.stream !== stream) return;
        const speech = guard.detect(samples, speaker);
        if (speech && interrupt()) stream.push(speech);
      },
    });
    micRef.current = { capture, stream, guard };
    capture.setListening(activeSourcesRef.current.size === 0);
    void capture.start().catch(() => {
      if (micRef.current?.capture === capture) {
        stopMic();
        setError("Could not access microphone for Live Desktop.");
      }
    });
    return stopMic;
  }, [chatId, sessionId, mediaGeneration, micGeneration, shouldStreamMic, opts.hasStandardApproval, ensureAudioContext, interrupt, stopMic, stopPlayback, suspendLive]);

  // Always stop an active Live Desktop session when Voice Mode unmounts.
  useEffect(() => {
    return () => {
      starting.current?.abort();
      stopPlayback();
      const current = sessionRef.current;
      if (current.sessionId) {
        void stopLiveDesktop(current.chatId, current.sessionId, "voice_closed").catch(() => undefined);
      }
      if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
        void audioCtxRef.current.close().catch(() => undefined);
      }
    };
  }, [stopPlayback]);

  const openConsentDialog = useCallback(async () => {
    setError(null);
    setConsentOpen(true);
    setLoadingApps(true);
    try {
      const [appsRes, statusRes] = await Promise.all([
        getLiveDesktopApps(chatId),
        getLiveDesktopStatus(chatId).catch(() => null),
      ]);
      setApps(appsRes.apps);
      if (statusRes) setPermissionWarning(statusRes.permissionWarning);
    } catch (err) {
      setApps([]);
      setError(err instanceof Error ? err.message : "Could not list open desktop apps.");
    } finally {
      setLoadingApps(false);
    }
  }, [chatId]);

  const closeConsentDialog = useCallback(() => {
    setConsentOpen(false);
    setError(null);
  }, []);

  const startLive = useCallback(
    async (selectedApps: string[], allowDelegation: boolean, shareResults: boolean) => {
      if (starting.current) return;
      const abort = new AbortController();
      starting.current = abort;
      setBusy(true);
      setError(null);
      try {
        const targetChatId = chatId ?? (await ensureChatIdRef.current?.()) ?? null;
        if (abort.signal.aborted) return;
        if (!targetChatId) {
          setError("Could not create a conversation for Live Desktop.");
          return;
        }
        ensureAudioContext();
        const original = sessionRef.current;
        const res = await startLiveDesktop(targetChatId, {
          consentConfirmed: true,
          selectedApps,
          allowDelegation,
          shareResults: allowDelegation && shareResults,
        }, abort.signal);
        if (abort.signal.aborted || !currentLiveOwner()) return;
        if (res?.state && (sessionRef.current === original ||
          (sessionRef.current.phase === "connecting" && sessionRef.current.sessionId === res.state.sessionId))) {
          setSession(res.state);
        }
        setConsentOpen(false);
      } catch (err) {
        if (abort.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Could not start Live Desktop.");
      } finally {
        starting.current = null;
        setBusy(false);
      }
    },
    [chatId, ensureAudioContext, setSession],
  );

  const pauseLive = useCallback(() => suspendLive(false), [suspendLive]);
  const stopLive = useCallback(() => suspendLive(true), [suspendLive]);

  const resumeLive = useCallback(async () => {
    const original = sessionRef.current;
    if (!chatId || original.chatId !== chatId || !original.sessionId) return;
    setBusy(true);
    try {
      const res = await resumeLiveDesktop(chatId, original.sessionId);
      if (res?.state && sessionRef.current === original) setSession(res.state);
      if (sessionRef.current.sessionId === original.sessionId) setStalledSession(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not resume Live Desktop.");
    } finally {
      setBusy(false);
    }
  }, [chatId, setSession]);

  const decideApproval = useCallback(
    async (decision: "approve" | "deny", via: "click" | "local-voice" = "click") => {
      if (!chatId || !session.pendingApproval || !sessionId) return;
      setBusy(true);
      setError(null);
      try {
        await decideLiveDesktopApproval(chatId, {
          sessionId,
          approvalId: session.pendingApproval.id,
          decision,
          displayedHash: session.pendingApproval.displayedHash,
          via,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Approval could not be submitted.");
      } finally {
        setBusy(false);
      }
    },
    [chatId, sessionId, session.pendingApproval],
  );

  return {
    available,
    audioStalled,
    blockedReason,
    permissionWarning,
    active,
    speaking,
    interrupt,
    session,
    consentOpen,
    apps,
    loadingApps,
    busy,
    error,
    userTranscript: transcript?.lines.findLast((line) => line.role === "user")?.text ?? "",
    assistantTranscript: suppressOutput.current ? "" : transcript?.lines.findLast((line) => line.role === "assistant")?.text ?? "",
    openConsentDialog,
    closeConsentDialog,
    startLive,
    pauseLive,
    resumeLive,
    stopLive,
    decideApproval,
  };
}
