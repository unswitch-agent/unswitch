import { sendApproval } from "@/lib/disclosureDecision";
import { reviewMessages, useReviewMessages } from "@/lib/live-reviews";
import { toAttachment } from "@/lib/attachments";
import { rememberApproval, type RememberChoice } from "@/lib/webApproval";
import { clearDecisionAction, recordDecisionAction } from "@/lib/decisionGuard";
import { api } from "@/lib/api";
import { t, useLocale } from "@/lib/i18n";
import { hasArtifactRenderer } from "@/lib/pluginUi";
import { readString, STORAGE_KEYS, writeString } from "@/lib/storage";
import { attempt, useApp } from "@/lib/store";
import type { ChatMessage, ConnectPart, LinkPart } from "@shared/types";
import type { VoiceLocalFallbackReason } from "@shared/voice";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { type ListenMode, MicCapture, MicError, type MicProblem } from "./capture";
import { SpeechPlayer } from "./player";
import { useDesktopBargeIn } from "./useDesktopBargeIn";
import { detailsNotice, SpeechSegmenter, toSpokenSentences } from "@shared/voice-speech";
import { saveVoiceSettings, transcribe } from "./voiceApi";
import { approvalPrompt, pendingReview, spokenDecision, type VoiceDecision } from "./voiceApproval";
import { compatibleVoicesFor, pickVoiceForLocale, resolveVoiceLocale, voiceKeyFor } from "./voiceSelection";
import type { Phase } from "./VoiceOrb";
import { useVoiceEngine } from "./useVoiceEngine";
import { useVoiceVisuals } from "./useVoiceVisuals";

const EMPTY: ChatMessage[] = [];

export type MicState = "starting" | "on" | MicProblem;

interface Turn {
  /** Ignore conversation history already present when this utterance was sent. */
  earlierMessages: Set<string>;
  /** The person cut the reply short; nothing more from it is read aloud. */
  interrupted: boolean;
  segmenters: Map<string, SpeechSegmenter>;
  /** Review cards and errors already announced. */
  announced: Set<string>;
}

/**
 * Manages the full lifecycle of a live half-duplex voice session: local voice engine readiness,
 * microphone capture, speech-to-text, sending through the active chat, streaming TTS playback,
 * reviewing requests and continuing the same spoken turn after a decision.
 */
export function useVoiceSession(voiceFor: string) {
  const isNew = voiceFor === "new" || voiceFor.startsWith("new:");
  const chatId = isNew ? null : voiceFor;
  const newChatOptions = useApp(s => isNew ? s.voiceNewChatOptions : undefined);
  const projectId = voiceFor.startsWith("new:") ? voiceFor.slice(4) : null;
  const chat = useApp((s) => (chatId ? s.chats.find((c) => c.id === chatId) : undefined));
  const messages = useReviewMessages(useApp((s) => (chatId ? (s.messages[chatId] ?? EMPTY) : EMPTY)));
  const review = useMemo(() => pendingReview(messages), [messages]);
  const featureReview = useApp(s => s.featureReview);
  const approval = review?.approval ?? featureReview?.card;
  const setupOtherApp = useApp((s) => s.setupOtherApp);
  const modalOpen = useApp((s) => Boolean(s.connectApp || s.modelDialog || s.paletteOpen || s.setupOtherApp || s.voiceSuspendedByPlugin));
  const [dismissedLinkId, setDismissedLinkId] = useState<string | null>(null);
  const prevSetupOtherRef = useRef<{ id: string } | null>(null);
  const [mediaPlaying, setMediaPlaying] = useState(false);
  const [liveOwnsAudio, setLiveOwnsAudio] = useState(false);
  const reserved = useRef(false);
  const releaseAudio = useRef<(() => void) | null>(null);
  const [detailsMessageId, setDetailsMessageId] = useState<string | null>(null);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const submitting = useRef<string | null>(null);
  const artifacts = useApp((s) => s.artifacts);
  const locale = useLocale();
  const prompt = useMemo(() => approval && approvalPrompt(approval, (key, vars) => t(key, vars, locale), locale), [approval, locale]);
  const navigate = useNavigate();

  const alive = useRef(true);
  const { engine, engineNote, refresh, prepare } = useVoiceEngine(locale, alive);
  const [mic, setMic] = useState<MicState>("starting");
  const [micAttempt, setMicAttempt] = useState(0);
  const [suspended, setSuspended] = useState(false);
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [hearing, setHearing] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [sending, setSending] = useState(false);
  const [awaitingReply, setAwaitingReply] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [failedMessage, setFailedMessage] = useState<string | null>(null);
  const [excludedPreviews, setExcludedPreviews] = useState<string[]>([]);
  const excludedPreviewsRef = useRef<string[]>([]);
  const [hasSpoken, setHasSpoken] = useState(false);
  const [caption, setCaption] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [localFallbackReason, setLocalFallbackReason] = useState<VoiceLocalFallbackReason | null>(null);
  const [trustingElevenLabs, setTrustingElevenLabs] = useState(false);
  const [speechLanguage, setSpeechLanguage] = useState(() => readString(`${STORAGE_KEYS.voice}.inputLanguage`) || "default");
  const voiceLocale = resolveVoiceLocale(speechLanguage, locale);
  const [voice, setVoice] = useState(() => readString(voiceKeyFor(voiceLocale)));

  const ctxRef = useRef<AudioContext | null>(null);
  const captureRef = useRef<MicCapture | null>(null);
  const approvalId = useRef(approval?.id);
  approvalId.current = approval?.id;
  const playerRef = useRef<SpeechPlayer | null>(null);
  const turn = useRef<Turn | null>(null);
  const voiceRef = useRef(voice);
  const voiceLocaleRef = useRef(voiceLocale);
  const engineRef = useRef(engine);
  const localeRef = useRef(locale);
  const chatIdRef = useRef(chatId);
  const busyRef = useRef(false);
  const mayListen = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const {
    bargeInMuted,
    setBargeInMuted,
    bargeInHolding,
    currentGen: bargeInGen,
    invalidateBoundary: invalidateBargeIn,
    onSpeechStart: onBargeInStart,
    onSpeechDiscard: onBargeInDiscard,
    releaseHold: releaseBargeInHold,
    handleTranscript: handleBargeInTranscript,
  } = useDesktopBargeIn({ chatId, approvalId: approval?.id, alive });
  voiceRef.current = voice;
  voiceLocaleRef.current = voiceLocale;
  engineRef.current = engine;
  localeRef.current = locale;
  chatIdRef.current = chatId;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      pending.current?.abort();
    };
  }, []);

  const compatibleVoices = useMemo(() => compatibleVoicesFor(engine, voiceLocale), [engine, voiceLocale]);

  useEffect(() => {
    if (!engine) return;
    setVoice(pickVoiceForLocale(voiceLocale, engine));
  }, [voiceLocale, engine]);

  // Audio belongs to the card (or ordinary conversation) on screen when capture started.
  // Dropping the partial clip and transcription together prevents an answer crossing that boundary.
  useEffect(() => {
    const changed = () => {
      if (document.hidden) {
        pending.current?.abort();
        captureRef.current?.setListening(false);
      }
      setVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);

  useLayoutEffect(() => {
    setNote(null);
    invalidateBargeIn();
    return () => {
      pending.current?.abort();
      captureRef.current?.setListening(false);
      invalidateBargeIn();
    };
  }, [voiceFor, approval?.id, muted, suspended, modalOpen, locale, micAttempt, speechLanguage, invalidateBargeIn]);

  // The click reserves audio synchronously. Even if the engine or getUserMedia finishes
  // later, ordinary capture must stay closed until both consent and Live have ended.
  const onLiveAudioOwnershipChange = useCallback((owned: boolean) => {
    if (owned === reserved.current) return;
    reserved.current = owned;
    setLiveOwnsAudio(owned);
    if (!owned) return;
    mayListen.current = false;
    releaseAudio.current?.();
    pending.current?.abort();
    pending.current = null;
    busyRef.current = false;
    invalidateBargeIn();
    if (turn.current) turn.current.interrupted = true;
    setSpeaking(false);
    setHearing(false);
    setLevel(0);
    setMic("starting");
    setSuspended(false);
    setTranscribing(false);
    setSending(false);
    setAwaitingReply(false);
    setCaption("");
  }, [invalidateBargeIn]);

  useEffect(() => {
    if (!mediaPlaying) return;
    pending.current?.abort();
    captureRef.current?.setListening(false);
  }, [mediaPlaying]);

  useLayoutEffect(() => {
    setFailedMessage(null);
    setFiles([]);
    setMediaPlaying(false);
    excludedPreviewsRef.current = [];
    setExcludedPreviews([]);
  }, [voiceFor, approval?.id]);

  const toggleExcludedPreview = useCallback((id: string) => {
    const cur = excludedPreviewsRef.current;
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    excludedPreviewsRef.current = next;
    setExcludedPreviews(next);
  }, []);

  function stillDisplayed(partId: string | undefined) {
    const state = useApp.getState();
    if (!alive.current || document.hidden || state.connectApp || state.modelDialog || state.paletteOpen || state.setupOtherApp || state.voiceFor !== voiceFor) return false;
    const displayed = chatId ? pendingReview(reviewMessages(state.messages[chatId] ?? EMPTY)) : undefined;
    return (displayed?.approval.id ?? state.featureReview?.card.id) === partId;
  }

  async function decide(choice: VoiceDecision, remember: RememberChoice = false, via: "voice" | "click" = "click") {
    if (via === "voice" && review?.message.liveDelegation) return;
    if (!approval || !stillDisplayed(approval.id) || submitting.current === approval.id) return;
    recordDecisionAction(approval.id);
    submitting.current = approval.id;
    setSubmitted(approval.id);
    pending.current?.abort();
    captureRef.current?.setListening(false);
    // A tap can answer during the prompt. Stop its audio and let the turn continue.
    playerRef.current?.stop();
    setSpeaking(false);
    setNote(null);
    const permanent = via !== "voice" && choice === "approve" ? rememberApproval(remember) : {};
    try {
      if (featureReview?.card.id === approval.id) {
        const excluded = choice === "approve" && excludedPreviewsRef.current.length ? excludedPreviewsRef.current : undefined;
        const reply = await featureReview.decide(choice, excluded, via);
        if (reply && stillDisplayed(undefined)) {
          setCaption(reply);
          if (engineRef.current?.provider !== "none") {
            for (const sentence of toSpokenSentences(reply, true, localeRef.current).sentences) {
              playerRef.current?.enqueue(sentence);
            }
          }
        }
        return;
      }
      if (!chatId) return;
      await sendApproval(chatId, approval, { decision: choice, via, ...permanent });
    } catch (err) {
      if (submitting.current !== approval.id || !alive.current) return;
      clearDecisionAction(approval.id);
      submitting.current = null;
      setSubmitted(null);
      if (featureReview?.card.id === approval.id && stillDisplayed(undefined)) {
        const message = err instanceof Error ? err.message : t("fastforward.inferError");
        setNote(message);
        if (engineRef.current?.provider !== "none") {
          for (const sentence of toSpokenSentences(message, true, localeRef.current).sentences) {
            playerRef.current?.enqueue(sentence);
          }
        }
      } else if (stillDisplayed(approval.id)) {
        const message = t("voice.approval.failed");
        setNote(message);
        playerRef.current?.enqueue(message, locale, undefined, `approval:${approval.id}`);
      }
    }
  }

  // ---------- What the person said ----------

  const onUtterance = useRef<(audio: Float32Array, mode: ListenMode) => void>(() => undefined);
  onUtterance.current = async (audio, mode) => {
    const partId = approval?.id;
    const capturedGen = bargeInGen();
    if (busyRef.current || !mayListen.current || playerRef.current?.active || !stillDisplayed(partId)) {
      if (mode === "barge-in") releaseBargeInHold();
      return;
    }
    if (mode === "barge-in" && partId) {
      releaseBargeInHold();
      return;
    }
    if (partId && submitting.current === partId) return;
    busyRef.current = true;
    setTranscribing(true);
    setNote(null);
    const abort = new AbortController();
    pending.current = abort;
    let text = "";
    try {
      const lang =
        mode === "decision" && partId
          ? new Intl.Locale(locale).language
          : speechLanguage === "default"
            ? undefined
            : speechLanguage;
      ({ text } = await transcribe(audio, abort.signal, lang));
    } catch (err) {
      if (pending.current !== abort) return;
      if (mode === "barge-in") releaseBargeInHold();
      if (!abort.signal.aborted && alive.current) setNote(err instanceof Error ? err.message : t("voice.transcribeError"));
      if (alive.current) setTranscribing(false);
      busyRef.current = false;
      return;
    }
    if (!alive.current || pending.current !== abort) return;
    if (mode === "barge-in") {
      setTranscribing(false);
      busyRef.current = false;
      if (abort.signal.aborted || playerRef.current?.active || approvalId.current) {
        releaseBargeInHold();
        return;
      }
      // Rule 5: barge-in audio can ONLY stop or redirect — it NEVER enters `decide()`.
      await handleBargeInTranscript({
        text,
        capturedGen,
        onStop: () => interrupt(),
        onRedirectSent: () => setHasSpoken(true),
        onError: (err) => {
          if (alive.current) setNote(err instanceof Error ? err.message : t("voice.sendError"));
        },
      });
      return;
    }
    if ((!text && !partId) || abort.signal.aborted || playerRef.current?.active || !stillDisplayed(partId)) {
      setTranscribing(false);
      busyRef.current = false;
      return;
    }

    if (mode === "decision" && prompt) {
      setTranscribing(false);
      busyRef.current = false;
      const choice = spokenDecision(text, prompt);
      if (choice) {
        await decide(choice, false, "voice");
      } else {
        setNote(t("voice.approval.retry"));
        playerRef.current?.enqueue(prompt.commands, locale, undefined, partId ? `approval:${partId}` : undefined);
      }
      return;
    }

    try {
      if (abort.signal.aborted || !stillDisplayed(undefined)) return;
      await sendUtterance(text, abort.signal);
    } finally {
      if (pending.current === abort) {
        busyRef.current = false;
        if (alive.current) setTranscribing(false);
      }
    }
  };

  async function sendUtterance(text: string, signal: AbortSignal) {
    if (!text.trim() || signal.aborted || !stillDisplayed(undefined)) return;
    setSending(true);
    setTranscribing(false);
    setFailedMessage(null);
    setNote(null);
    try {
      const attachments = await Promise.all(files.map(toAttachment));
      if (signal.aborted || !stillDisplayed(undefined)) return;
      setCaption("");
      const history = chatId ? useApp.getState().messages[chatId] ?? EMPTY : EMPTY;
      turn.current = { earlierMessages: new Set(history.map(m => m.id)), interrupted: false, segmenters: new Map(), announced: new Set() };
      setAwaitingReply(true);
      const id = await useApp.getState().send(chatId, text, {
        ...newChatOptions, viaVoice: true, projectId, attachments, signal,
      });
      if (pending.current?.signal !== signal || !alive.current || useApp.getState().voiceFor !== voiceFor) return;
      if (!id) {
        setAwaitingReply(false);
        if (!signal.aborted && stillDisplayed(undefined)) {
          turn.current = null;
          setFailedMessage(text);
          if (engine?.provider !== "none") playerRef.current?.enqueue(t("voice.sendError"), locale);
        }
        return;
      }
      setHasSpoken(true);
      setFiles([]);
      if (!chatId) {
        useApp.getState().set({ voiceFor: id, voiceNewChatOptions: undefined });
        navigate(`/chat/${id}`);
      }
      const sentTurn = turn.current;
      window.setTimeout(() => {
        if (alive.current && turn.current === sentTurn) setAwaitingReply(false);
      }, 6000);
    } finally {
      if (pending.current?.signal === signal && alive.current) setSending(false);
    }
  }

  async function retrySend() {
    if (!failedMessage || busyRef.current || !stillDisplayed(undefined)) return;
    playerRef.current?.stop();
    setSpeaking(false);
    const abort = new AbortController();
    pending.current = abort;
    busyRef.current = true;
    try {
      await sendUtterance(failedMessage, abort.signal);
    } finally {
      if (pending.current === abort) busyRef.current = false;
    }
  }

  // ---------- Microphone and speaker ----------

  const ready = Boolean(engine?.ready);
  useEffect(() => {
    if (!ready || liveOwnsAudio || reserved.current) return;
    let cancelled = false;
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    ctxRef.current = ctx;
    let echoTail: number | undefined;
    const voiceForSpeech = (language?: string) => {
      const currentEngine = engineRef.current;
      if (currentEngine?.provider !== "kokoro") return voiceRef.current;
      const targetLocale = language ?? voiceLocaleRef.current;
      const current = voiceRef.current;
      if (current && currentEngine.voices.some((v) => v.id === current && v.locale === targetLocale)) return current;
      return currentEngine.voices.find((v) => v.locale === targetLocale)?.id ?? "";
    };
    const player = new SpeechPlayer(ctx, voiceForSpeech, {
      onBusy: () => {
        window.clearTimeout(echoTail);
        pending.current?.abort();
        captureRef.current?.setListening(false);
        invalidateBargeIn();
        setSpeaking(true);
      },
      onSentence: setCaption,
      onLocalFallback: (reason) => !cancelled && setLocalFallbackReason(reason),
      // Let the last sound leave the speaker before accepting a microphone command.
      onIdle: () => {
        const latency = Number.isFinite(ctx.outputLatency) ? Math.max(0, ctx.outputLatency * 1000) : 0;
        echoTail = window.setTimeout(() => setSpeaking(false), latency + (approvalId.current ? 80 : 350));
      },
      onProblem: () => setNote(t("voice.speakProblem")),
    }, engine?.provider, () => voiceLocaleRef.current);
    playerRef.current = player;

    let shown = 0;
    const capture = new MicCapture(ctx, {
      onLevel: (value, isHearing) => {
        const rounded = Math.round(value * 12) / 12;
        if (rounded !== shown) {
          shown = rounded;
          setLevel(rounded);
        }
        setHearing(isHearing);
      },
      onUtterance: (audio, mode) => onUtterance.current(audio, mode),
      onSpeechStart: (mode) => onBargeInStart(mode),
      onSpeechDiscard: (mode) => onBargeInDiscard(mode),
    });
    captureRef.current = capture;
    setMic("starting");
    setSpeaking(false);

    void ctx.resume().catch(() => undefined);
    capture.start().then(
      () => {
        if (cancelled) return;
        setMic("on");
        setSuspended(ctx.state !== "running");
      },
      (err: unknown) => !cancelled && setMic(err instanceof MicError ? err.kind : "failed"),
    );
    const onState = () => !cancelled && setSuspended(ctx.state !== "running");
    ctx.addEventListener("statechange", onState);

    const release = () => {
      if (cancelled) return;
      cancelled = true;
      releaseAudio.current = null;
      ctx.removeEventListener("statechange", onState);
      window.clearTimeout(echoTail);
      capture.stop();
      player.close();
      captureRef.current = null;
      playerRef.current = null;
      ctxRef.current = null;
      void ctx.close().catch(() => undefined);
    };
    releaseAudio.current = release;
    return release;
  }, [ready, liveOwnsAudio, micAttempt, engine?.provider, invalidateBargeIn, onBargeInStart, onBargeInDiscard]);

  // Only the current card owns the prompt. Stop it if a button, another tab or a locale change replaces it,
  // without cancelling post-decision replies enqueued after `decide()` clears the card.
  const speech = liveOwnsAudio || review?.message.liveDelegation ? undefined : prompt?.speech;
  useEffect(() => {
    const player = playerRef.current;
    if (!player || !speech || !approval?.id || submitting.current === approval.id) return;
    const owner = `approval:${approval.id}`;
    player.stop();
    player.enqueue(speech, locale, undefined, owner);
    return () => {
      if (player.stopIfOwner(owner)) setSpeaking(false);
    };
  }, [speech, approval?.id, voiceFor, locale, ready, micAttempt, engine?.provider]);

  // ---------- The reply and its review cards ----------

  const lastAssistant = useMemo(() => [...messages].reverse().find((m) => m.role === "assistant" && !m.liveDesktop), [messages]);
  const latestMessage = messages[messages.length - 1];
  const parts = lastAssistant?.parts ?? [];
  const connect = parts.find((p): p is ConnectPart => p.type === "connect" && p.status === "pending");
  const step = [...parts].reverse().find((p) => p.type === "activity" && (p.status === "running" || p.status === "waiting"));
  const running = Boolean(chat?.running);
  const latestLink = [...parts].reverse().find((p): p is LinkPart => p.type === "link");
  const link = latestLink && latestLink.id !== dismissedLinkId && (running || (Boolean(latestLink.otherApp) && lastAssistant?.id === latestMessage?.id))
    ? latestLink
    : undefined;
  const waiting = Boolean(approval || connect);

  useEffect(() => {
    setDismissedLinkId(null);
    setLocalFallbackReason(null);
    playerRef.current?.resetPrivacyFallback();
  }, [chatId]);

  useEffect(() => {
    if (engine?.provider !== "elevenlabs") {
      setLocalFallbackReason(null);
      playerRef.current?.resetPrivacyFallback();
    }
  }, [engine?.provider]);

  useEffect(() => {
    const prev = prevSetupOtherRef.current;
    prevSetupOtherRef.current = setupOtherApp;
    if (prev && !setupOtherApp && link?.otherApp?.id === prev.id) {
      const saved = useApp.getState().otherApps.some((a) => a.id === prev.id);
      if (saved) setDismissedLinkId(link.id);
    }
  }, [setupOtherApp, link?.id, link?.otherApp?.id]);

  const {
    visuals,
    activeVisual,
    activeVisualIndex,
    visualHidden,
    visualExpanded,
    hideVisual,
    showVisual,
    toggleVisualExpanded,
    stepVisual,
  } = useVoiceVisuals(messages, artifacts);

  const prevRunning = useRef(running);

  useEffect(() => {
    const justStarted = !prevRunning.current && running;
    prevRunning.current = running;
    if (justStarted && turn.current?.interrupted) {
      // Starting a fresh retry run (e.g. clicking "Try again" after an interrupted error turn)
      // must speak the new reply instead of inheriting `interrupted = true` from the prior turn.
      turn.current = null;
    }
    const player = playerRef.current;
    // Opening voice on an existing review or connect prompt should announce the card and speak the continuation.
    // Consume the preceding prose once so reopening does not replay the conversation.
    const pendingMessage = review?.message ?? ((connect || link?.otherApp) ? lastAssistant : undefined);
    if (!turn.current && pendingMessage) {
      const segmenter = new SpeechSegmenter(localeRef.current);
      const prefix = pendingMessage.parts?.filter((part) => part.type === "text").map((part) => part.text).join("\n\n") ?? "";
      segmenter.push(prefix + "\n\n", false);
      const history = messages.slice(0, messages.indexOf(pendingMessage));
      turn.current = { earlierMessages: new Set(history.map(m => m.id)), interrupted: false, segmenters: new Map([[pendingMessage.id, segmenter]]), announced: new Set() };
    } else if (!turn.current && running) {
      // Retrying an errored chat (or opening voice while a turn is already streaming) starts a fresh spoken turn.
      const cut = lastAssistant?.status === "streaming" ? messages.indexOf(lastAssistant) : messages.length;
      const history = cut >= 0 ? messages.slice(0, cut) : messages;
      turn.current = { earlierMessages: new Set(history.map((m) => m.id)), interrupted: false, segmenters: new Map(), announced: new Set() };
    }
    const current = turn.current;
    if (!current || !player) return;
    for (const message of messages) {
      // Only the Live bridge may relay a delegated answer, after its separate grant and privacy check.
      // This also protects a second tab with ordinary Voice Mode or ElevenLabs enabled.
      if (message.role !== "assistant" || message.liveDesktop || message.liveDelegation || current.earlierMessages.has(message.id)) continue;
      setAwaitingReply(false);
      let segmenter = current.segmenters.get(message.id);
      if (!segmenter) {
        segmenter = new SpeechSegmenter(localeRef.current);
        current.segmenters.set(message.id, segmenter);
      }
      const list = message.parts ?? [];
      if (list.some((p) => p.type === "artifact" && !hasArtifactRenderer(p.kind, "Voice"))) segmenter.noteSkipped();
      const texts = list.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : ""));
      const closed = list.length > 0 && list[list.length - 1].type !== "text";
      const done = message.status !== "streaming";
      const markdown = texts.join("\n\n") + (closed ? "\n\n" : "");
      if (current.interrupted || approval) continue;
      const fresh = segmenter.push(markdown, done);
      if (segmenter.hasSkipped && message.id === lastAssistant?.id) {
        setDetailsMessageId((prev) => (prev === message.id ? prev : message.id));
      }
      if (engine?.provider === "none") {
        const clean = toSpokenSentences(markdown, true, localeRef.current).sentences;
        if (segmenter.hasSkipped && done) clean.push(detailsNotice(localeRef.current));
        if (clean.length > 0) setCaption(clean.join(" "));
        continue;
      }
      for (const sentence of fresh) player.enqueue(sentence, undefined, chatId ? { chatId, messageId: message.id } : undefined);

      for (const part of list) {
        if (part.type === "link" && !connect && part.id === link?.id && !current.announced.has(part.id)) {
          current.announced.add(part.id);
          player.enqueue(t(part.otherApp ? "voice.spoken.setupApp" : "voice.spoken.link", { title: part.title }), localeRef.current);
        }
      }
      if (message.status === "error" && !current.announced.has(message.id)) {
        current.announced.add(message.id);
        player.enqueue(t("voice.spoken.error"), localeRef.current);
      }
    }
    if (connect && !lastAssistant?.liveDelegation && !approval && engine?.provider !== "none" && !current.announced.has(connect.id)) {
      current.announced.add(connect.id);
      player.enqueue(t("voice.spoken.connect", { reason: connect.reason }), localeRef.current);
    }
  }, [chatId, messages, review, lastAssistant, approval, connect, link, running, ready, engine?.provider]);

  // Keep the microphone off during TTS playback + echo tail, open for approvals in decision mode,
  // and open in barge-in mode while desktop actions run (stop/redirect only — never approve).
  const decisionBusy = Boolean(approval && submitted === approval.id);
  const desktopRunning = Boolean(
    running &&
      !approval &&
      !connect &&
      lastAssistant?.status === "streaming" &&
      parts.some((p) => p.type === "activity" && (p.app === "desktop" || p.tool.startsWith("desktop_"))),
  );
  const bargeInActive = Boolean(desktopRunning && !bargeInMuted && !awaitingReply && !connect);
  const listenMode: ListenMode | null =
    !ready || mic !== "on" || !visible || modalOpen || mediaPlaying || liveOwnsAudio || suspended || muted || transcribing || sending || speaking
      ? null
      : approval
        ? decisionBusy
          ? null
          : "decision"
        : bargeInActive
          ? "barge-in"
          : !awaitingReply && !running && !connect
            ? "conversation"
            : null;
  const canListen = listenMode !== null;
  mayListen.current = canListen;
  useLayoutEffect(() => {
    captureRef.current?.setListening(Boolean(listenMode && !playerRef.current?.active), listenMode ?? "conversation");
    if (!canListen) setHearing(false);
  }, [canListen, listenMode, micAttempt, voiceFor, locale, speechLanguage]);

  const interrupt = useCallback(() => {
    playerRef.current?.stop();
    setSpeaking(false);
    setCaption("");
    releaseBargeInHold({ cancelActive: true });
    if (turn.current) turn.current.interrupted = true;
    const id = chatIdRef.current;
    if (id && useApp.getState().chats.find((c) => c.id === id)?.running) void attempt(() => api.stop(id));
  }, [releaseBargeInHold]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat) return;
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(target.tagName)) return;
      if (!waiting && playerRef.current?.active) {
        e.preventDefault();
        interrupt();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [interrupt, waiting]);

  const chooseVoice = useCallback(
    (id: string) => {
      if (!compatibleVoices.some((v) => v.id === id)) return;
      setVoice(id);
      const provider = engine?.provider ?? "kokoro";
      writeString(voiceKeyFor(voiceLocale, provider), id);
      if (provider === "elevenlabs") {
        void saveVoiceSettings({ provider: "elevenlabs", voiceId: id }).catch(() => undefined);
      }
    },
    [voiceLocale, engine, compatibleVoices],
  );

  const resumeAudio = useCallback(() => {
    void ctxRef.current?.resume();
  }, []);

  const retryMic = useCallback(() => {
    setMicAttempt((n) => n + 1);
  }, []);

  const trustElevenLabs = useCallback(async () => {
    if (trustingElevenLabs || engineRef.current?.provider !== "elevenlabs") return;
    setTrustingElevenLabs(true);
    setNote(null);
    try {
      await saveVoiceSettings({
        provider: "elevenlabs",
        voiceId: voiceRef.current || engineRef.current?.voice || undefined,
        disclosurePolicy: "trust",
      });
      if (!alive.current) return;
      playerRef.current?.resetPrivacyFallback();
      setLocalFallbackReason(null);
      useApp.getState().toast(t("voice.trustElevenLabsSaved"), "ok");
    } catch (err) {
      if (alive.current) setNote(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      if (alive.current) setTrustingElevenLabs(false);
    }
  }, [trustingElevenLabs]);

  const phase: Phase = waiting ? "waiting" : speaking ? "speaking" : transcribing || sending || awaitingReply || running ? "thinking" : muted ? "muted" : hearing ? "listening" : "ready";

  return {
    lastAssistant,
    detailsOnScreen: Boolean(lastAssistant && detailsMessageId === lastAssistant.id),
    setMediaPlaying,
    mediaPlaying,
    onLiveAudioOwnershipChange,
    chatId,
    engine,
    engineNote,
    ready,
    mic,
    suspended,
    muted,
    setMuted,
    desktopRunning,
    bargeInActive,
    bargeInMuted,
    setBargeInMuted,
    bargeInHolding,
    level,
    transcribing,
    hasSpoken,
    failedMessage, retrySend,
    files, setFiles,
    speechLanguage, chooseSpeechLanguage: (code: string) => { setSpeechLanguage(code); writeString(`${STORAGE_KEYS.voice}.inputLanguage`, code); },
    caption,
    note,
    localFallbackReason,
    trustElevenLabs,
    trustingElevenLabs,
    voice,
    compatibleVoices,
    phase,
    approval,
    prompt,
    excludedPreviews,
    toggleExcludedPreview,
    decide,
    decisionBusy,
    speaking,
    connect,
    link,
    dismissLink: () => { if (link) setDismissedLinkId(link.id); },
    step,
    visuals,
    activeVisual,
    activeVisualIndex,
    visualHidden,
    visualExpanded,
    hideVisual,
    showVisual,
    toggleVisualExpanded,
    stepVisual,
    refresh,
    prepare,
    interrupt,
    chooseVoice,
    resumeAudio,
    retryMic,
  };
}
