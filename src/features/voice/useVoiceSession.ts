import { sendApproval } from "@/lib/disclosureDecision";
import { reviewMessages, useReviewMessages } from "@/lib/live-reviews";
import { toAttachment } from "@/lib/attachments";
import { rememberApproval, type RememberChoice } from "@/lib/webApproval";
import { clearDecisionAction, recordDecisionAction } from "@/lib/decisionGuard";
import { api } from "@/lib/api";
import { type MessageKey, t, useLocale } from "@/lib/i18n";
import { hasArtifactRenderer } from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";
import type { ChatMessage, ConnectPart, LinkPart } from "@shared/types";
import type { VoiceLocalFallbackReason } from "@shared/voice";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { type ListenMode, MicCapture, MicError, type MicProblem } from "./capture";
import { listenModeFor } from "./listening";
import { SpeechPlayer } from "./player";
import { questionPrompt } from "./questionPrompt";
import { saysNothing } from "./talkOver";
import { useDesktopBargeIn } from "./useDesktopBargeIn";
import { turnEnded, useNotStuck, useTalkOver } from "./useTalkOver";
import { answerPerson } from "@/features/screen/confirm";
import { alongWith, useSpokenScreen } from "./useSpokenScreen";
import { isVoiceStopCommand } from "@shared/voice-barge-in";
import { detailsNotice, SpeechSegmenter, toSpokenSentences } from "@shared/voice-speech";
import { transcribe } from "./voiceApi";
import { approvalPrompt, pendingReview, spokenDecision, type VoiceDecision } from "./voiceApproval";
import type { Phase } from "./VoiceOrb";
import { useSpeechLanguage, useVoiceChoice } from "./useVoiceChoice";
import { useVoiceEngine } from "./useVoiceEngine";
import { useVoiceVisuals } from "./useVoiceVisuals";
import type { Turn } from "./voiceTurn";
import { useInView, useSpaceKey } from "./useVoiceWindow";
import { useWholeSentence } from "./useWholeSentence";

const EMPTY: ChatMessage[] = [];

export type MicState = "starting" | "on" | MicProblem;

/**
 * Manages the full lifecycle of a live half-duplex voice session: local voice engine readiness,
 * microphone capture, speech-to-text, sending through the active chat, streaming TTS playback,
 * reviewing requests and continuing the same spoken turn after a decision.
 */
export function useVoiceSession(voiceFor: string, { bar, onBar, onEnd }: { /** The page is in view, and can be used by voice. */ bar: boolean; onBar: () => void; onEnd: () => void }) {
  const isNew = voiceFor === "new" || voiceFor.startsWith("new:");
  const chatId = isNew ? null : voiceFor;
  const newChatOptions = useApp(s => isNew ? s.voiceNewChatOptions : undefined);
  const projectId = voiceFor.startsWith("new:") ? voiceFor.slice(4) : null;
  const chat = useApp((s) => (chatId ? s.chats.find((c) => c.id === chatId) : undefined));
  const messages = useReviewMessages(useApp((s) => (chatId ? (s.messages[chatId] ?? EMPTY) : EMPTY)));
  const review = useMemo(() => pendingReview(messages), [messages]);
  const featureReview = useApp(s => s.featureReview);
  const approval = review?.approval ?? featureReview?.card;
  // What this window asks about the page. An approval comes first.
  const waitingQuestion = useApp(s => s.screenQuestion);
  const question = approval ? undefined : waitingQuestion;
  const cardId = approval?.id ?? question?.id;
  /** What the vault asks before something leaves this computer. Only a press answers it, so nothing is heard meanwhile. */
  const permission = useApp(s => s.pendingPermission && (!s.pendingPermission.chatId || s.pendingPermission.chatId === chatId) ? s.pendingPermission : null);
  const setupOtherApp = useApp((s) => s.setupOtherApp);
  const modalOpen = useApp((s) => Boolean(s.connectApp || s.modelDialog || s.paletteOpen || s.setupOtherApp || s.voiceSuspendedByPlugin));
  const [dismissedLinkId, setDismissedLinkId] = useState<string | null>(null);
  const prevSetupOtherRef = useRef<{ id: string } | null>(null);
  const [mediaPlaying, setMediaPlaying] = useState(false);
  const [liveOwnsAudio, setLiveOwnsAudio] = useState(false);
  const reserved = useRef(false);
  const releaseAudio = useRef<(() => void) | null>(null);
  const [detailsMessageId, setDetailsMessageId] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const submitting = useRef<string | null>(null);
  const artifacts = useApp((s) => s.artifacts);
  const locale = useLocale();
  const prompt = useMemo(() => {
    const say = (key: MessageKey, vars?: Record<string, string | number>) => t(key, vars, locale);
    return approval ? approvalPrompt(approval, say, locale) : question && questionPrompt(question, say);
  }, [approval, question, locale]);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const screen = useSpokenScreen({ bar, onBar, onEnd, onProblem: tell });
  /** What went along last, and the question the person left behind by doing something else. */
  const sentAbout = useRef<string>(undefined);
  const movedOn = useRef<string>(undefined);

  const alive = useRef(true);
  const { speechLanguage, voiceLocale, chooseSpeechLanguage } = useSpeechLanguage(locale);
  const { engine, engineNote, refresh, prepare } = useVoiceEngine(locale, voiceLocale, alive);
  const { voice, voiceForSpeech, speechLocale, ...voices } = useVoiceChoice(engine, voiceLocale);
  const [mic, setMic] = useState<MicState>("starting");
  const [micAttempt, setMicAttempt] = useState(0);
  const [suspended, setSuspended] = useState(false);
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [hearing, setHearing] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [sending, setSending] = useState(false);
  const [awaitingReply, setAwaitingReply] = useState(false);
  /** Sent, and its turn may not show as running yet. */
  const awaitingRef = useRef(false);
  awaitingRef.current = awaitingReply;
  const [speaking, setSpeaking] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [failedMessage, setFailedMessage] = useState<string | null>(null);
  const [excludedPreviews, setExcludedPreviews] = useState<string[]>([]);
  const excludedPreviewsRef = useRef<string[]>([]);
  const [hasSpoken, setHasSpoken] = useState(false);
  const [caption, setCaption] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [localFallbackReason, setLocalFallbackReason] = useState<VoiceLocalFallbackReason | null>(null);

  const ctxRef = useRef<AudioContext | null>(null);
  const captureRef = useRef<MicCapture | null>(null);
  const approvalId = useRef(cardId);
  approvalId.current = cardId;
  const playerRef = useRef<SpeechPlayer | null>(null);
  const turn = useRef<Turn | null>(null);
  const engineRef = useRef(engine);
  const localeRef = useRef(locale);
  const chatIdRef = useRef(chatId);
  const busyRef = useRef(false);
  const whole = useWholeSentence(), wholeRef = useRef(whole);
  wholeRef.current = whole;
  /** The first message made its chat, and the person may be talking on meanwhile. */
  const madeChat = useRef(false);
  const mayListen = useRef<ListenMode | null>(null);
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
  } = useDesktopBargeIn({ chatId, approvalId: cardId, alive });
  const { over, sentence, saying, canHear, onSentence, onStart: onOverStart, onDiscard: onOverDiscard, goOn, done: doneOver } = useTalkOver(playerRef, captureRef);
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

  const visible = useInView(() => {
    pending.current?.abort();
    captureRef.current?.setListening(false);
  });
  // Audio belongs to the card (or ordinary conversation) on screen when capture started.
  // Dropping the partial clip and transcription together prevents an answer crossing that boundary.
  useLayoutEffect(() => {
    setNote(null);
    invalidateBargeIn();
    return () => {
      if (madeChat.current) { madeChat.current = false; return; }
      pending.current?.abort();
      captureRef.current?.setListening(false);
      wholeRef.current.forget();
      invalidateBargeIn();
    };
  }, [voiceFor, cardId, muted, suspended, modalOpen, locale, micAttempt, speechLanguage, screen.dictating, invalidateBargeIn]);

  // The click reserves audio synchronously. Even if the engine or getUserMedia finishes
  // later, ordinary capture must stay closed until both consent and Live have ended.
  const onLiveAudioOwnershipChange = useCallback((owned: boolean) => {
    if (owned === reserved.current) return;
    reserved.current = owned;
    setLiveOwnsAudio(owned);
    if (!owned) return;
    mayListen.current = null;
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
  }, [voiceFor, cardId]);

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
    return (displayed?.approval.id ?? state.featureReview?.card.id ?? state.screenQuestion?.id) === partId;
  }

  async function decide(choice: VoiceDecision, remember: RememberChoice = false, via: "voice" | "click" = "click") {
    if (question && stillDisplayed(question.id)) {
      recordDecisionAction(question.id);
      playerRef.current?.stop();
      setSpeaking(false);
      setNote(null);
      const said = await answerPerson(question.id, choice === "approve");
      if (said && alive.current && stillDisplayed(undefined)) tell(said);
      return;
    }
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

  /** Something this window says by itself, without the assistant. */
  function tell(words: string) {
    setCaption(words);
    if (engineRef.current?.provider !== "none") for (const sentence of toSpokenSentences(words, true, localeRef.current).sentences) playerRef.current?.enqueue(sentence);
  }

  /** What was heard is dealt with, and the next clip can be. */
  function free() {
    busyRef.current = false;
    if (!alive.current) return;
    setTranscribing(false);
    whole.next();
  }

  /** Without sound, nothing more followed what was said before. */
  const onUtterance = useRef<(audio: Float32Array | null, mode: ListenMode) => void>(() => undefined);
  onUtterance.current = async (audio, mode) => {
    const partId = cardId;
    const capturedGen = bargeInGen();
    const letGo = () => { if (mode === "barge-in") releaseBargeInHold(); else if (mode === "over") goOn(); };
    if (busyRef.current && audio && !partId && mode !== "barge-in" && !desktopRunning && !screen.dictating && mayListen.current) return whole.keep(audio);
    if (busyRef.current || !mayListen.current || playerRef.current?.active || !stillDisplayed(partId) || partId && (mode === "barge-in" || mode === "over")) return letGo();
    if (partId && submitting.current === partId) return;
    if (mode === "over" && screen.dictating) interrupt();
    if (audio && (mode === "conversation" || mode === "over") && !partId && screen.dictating) return screen.writeDown(audio, pending, { language: speechLanguage === "default" ? undefined : speechLanguage, still: () => stillDisplayed(undefined), tell, note: words => alive.current && setNote(words) });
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
      if (audio) ({ text } = await transcribe(audio, abort.signal, lang, mode === "decision"));
    } catch (err) {
      if (pending.current !== abort) return;
      letGo();
      if (!abort.signal.aborted && alive.current) setNote(err instanceof Error ? err.message : t("voice.transcribeError"));
      return free();
    }
    if (!alive.current || pending.current !== abort) return;
    if (mode === "over" || mode === "conversation" && !partId) {
      const dropped = abort.signal.aborted || !!approvalId.current;
      const nothing = dropped || (mode === "over" ? saysNothing(text, saying.current) : !text.trim());
      if (mode === "over" && !dropped && isVoiceStopCommand(text)) {
        whole.forget();
        interrupt();
        return free();
      }
      if (dropped) whole.forget();
      const all = whole.join(nothing ? "" : text, !dropped && !desktopRunning && !!captureRef.current?.hearing);
      if (!all) { if (all === "") goOn(); return free(); }
      text = all;
      if (mode === "over") {
        if (desktopRunning) { doneOver(); playerRef.current?.stop(); setSpeaking(false); }
        else { const justSent = awaitingRef.current; interrupt(); await turnEnded(chatIdRef.current, abort.signal, justSent); }
      }
    }
    if (mode === "barge-in" || mode === "over" && desktopRunning) {
      free();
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
      return free();
    }

    if (mode === "decision" && prompt) {
      free();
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
      // Files wait for a message, so what is said with them is one.
      const done = files.length ? undefined : await screen.take(text, askedSomething && movedOn.current !== latestMessage?.id);
      if (!alive.current) return;
      if (done) {
        movedOn.current = latestMessage?.id;
        setHasSpoken(true);
        if (done === true) setCaption(`“${text.trim()}”`);
        else tell(done);
        return;
      }
      await sendUtterance(text, abort.signal);
    } finally {
      if (pending.current === abort) free();
    }
  };
  useEffect(() => {
    const audio = busyRef.current ? null : wholeRef.current.take();
    if (audio) onUtterance.current(audio, "over");
  }, [whole.dealtWith]);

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
      const about = bar ? alongWith(!chatId, sentAbout.current) : newChatOptions?.about;
      const id = await useApp.getState().send(chatId, text, {
        ...newChatOptions, about, ...(bar ? { screen: screen.inSight() } : {}), viaVoice: true, projectId, attachments, signal,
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
      if (about) sentAbout.current = JSON.stringify(about);
      if (!chatId) {
        madeChat.current = true;
        useApp.getState().set({ voiceFor: id, voiceNewChatOptions: undefined });
        // Someone who talks to a page stays on it.
        if (!bar || pathname === "/") navigate(`/chat/${id}`);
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
      if (pending.current === abort) free();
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
    const player = new SpeechPlayer(ctx, voiceForSpeech, {
      onBusy: () => {
        window.clearTimeout(echoTail);
        pending.current?.abort();
        if (mayListen.current !== "over" || !canHear()) captureRef.current?.setListening(false);
        invalidateBargeIn();
        setSpeaking(true);
      },
      onSentence: (text, byDevice) => { setCaption(text); onSentence(text, byDevice); },
      onSource: source => captureRef.current?.compareWith(source),
      onLocalFallback: (reason) => !cancelled && setLocalFallbackReason(reason),
      // Let the last sound leave the speaker before accepting a microphone command.
      onIdle: () => {
        const latency = Number.isFinite(ctx.outputLatency) ? Math.max(0, ctx.outputLatency * 1000) : 0;
        echoTail = window.setTimeout(() => setSpeaking(false), latency + (approvalId.current ? 80 : 350));
      },
      onProblem: () => setNote(t("voice.speakProblem")),
    }, engine?.provider, speechLocale);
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
      onSpeechStart: (mode) => { onBargeInStart(mode); onOverStart(mode); },
      onSpeechDiscard: (mode) => { onBargeInDiscard(mode); onOverDiscard(mode); if (wholeRef.current.begun && !busyRef.current) onUtterance.current(null, mode); },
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
  }, [ready, liveOwnsAudio, micAttempt, engine?.provider, voiceForSpeech, speechLocale, invalidateBargeIn, onBargeInStart, onBargeInDiscard, canHear, onSentence, onOverStart, onOverDiscard]);

  // Only the current card owns the prompt. Stop it if a button, another tab or a locale change replaces it,
  // without cancelling post-decision replies enqueued after `decide()` clears the card.
  const speech = liveOwnsAudio || review?.message.liveDelegation ? undefined : prompt?.speech;
  useEffect(() => {
    const player = playerRef.current;
    if (!player || !speech || !cardId || submitting.current === cardId) return;
    const owner = `approval:${cardId}`;
    player.stop();
    player.enqueue(speech, locale, undefined, owner);
    return () => {
      if (player.stopIfOwner(owner)) setSpeaking(false);
      setCaption(shown => speech.includes(shown) ? "" : shown);
    };
  }, [speech, cardId, voiceFor, locale, ready, micAttempt, engine?.provider]);

  // ---------- The reply and its review cards ----------

  const lastAssistant = useMemo(() => [...messages].reverse().find((m) => m.role === "assistant" && !m.liveDesktop), [messages]);
  const latestMessage = messages[messages.length - 1];
  const parts = lastAssistant?.parts ?? [];
  const lastWords = latestMessage?.role === "assistant" ? latestMessage.parts?.findLast(part => part.type === "text")?.text : undefined;
  const askedSomething = !!lastWords && /\?["”»)*_]*\s*$/.test(lastWords);
  const connect = parts.find((p): p is ConnectPart => p.type === "connect" && p.status === "pending");
  const step = [...parts].reverse().find((p) => p.type === "activity" && (p.status === "running" || p.status === "waiting"));
  const running = Boolean(chat?.running);
  const latestLink = [...parts].reverse().find((p): p is LinkPart => p.type === "link");
  const link = latestLink && latestLink.id !== dismissedLinkId && (running || (Boolean(latestLink.otherApp) && lastAssistant?.id === latestMessage?.id))
    ? latestLink
    : undefined;
  const waiting = Boolean(cardId || connect);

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
      // The question on screen says it all, so nothing is said over it or after it.
      if (question) continue;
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
  }, [chatId, messages, review, lastAssistant, approval, question, connect, link, running, ready, engine?.provider]);

  // Open for approvals in decision mode, in barge-in mode while desktop actions run (stop/redirect only — never approve),
  // and over the assistant's own voice only where that can be told from the person's.
  const decisionBusy = Boolean(approval && submitted === approval.id);
  const desktopRunning = Boolean(
    running &&
      !cardId &&
      !connect &&
      lastAssistant?.status === "streaming" &&
      parts.some((p) => p.type === "activity" && (p.app === "desktop" || p.tool.startsWith("desktop_"))),
  );
  const bargeInActive = Boolean(desktopRunning && !bargeInMuted && !awaitingReply && !connect);
  const busy = transcribing || sending, overVoice = canHear();
  const listenMode = listenModeFor({
    open: ready && mic === "on" && visible && !modalOpen && !mediaPlaying && !liveOwnsAudio && !suspended && !muted && !permission,
    busy, card: Boolean(cardId), decisionBusy, connect: Boolean(connect), speaking, overVoice, over, running, awaitingReply, desktopRunning, bargeInMuted,
  });
  mayListen.current = listenMode;
  useLayoutEffect(() => {
    captureRef.current?.setListening(Boolean(listenMode && (listenMode === "over" || !playerRef.current?.active)), listenMode ?? "conversation");
    if (!listenMode) { setHearing(false); wholeRef.current.forgetBeginning(); }
  }, [listenMode, sentence, micAttempt, voiceFor, locale, speechLanguage, screen.dictating]);
  useNotStuck(over && listenMode !== "over" && !busy, goOn);

  const interrupt = useCallback(() => {
    playerRef.current?.stop();
    doneOver();
    setSpeaking(false);
    setCaption("");
    releaseBargeInHold({ cancelActive: true });
    if (turn.current) turn.current.interrupted = true;
    const id = chatIdRef.current;
    if (id && (awaitingRef.current || useApp.getState().chats.find((c) => c.id === id)?.running)) void attempt(() => api.stop(id));
    setAwaitingReply(false);
  }, [releaseBargeInHold, doneOver]);

  useSpaceKey(() => {
    const talking = !waiting && !!playerRef.current?.active;
    if (talking) interrupt();
    return talking;
  });

  const resumeAudio = useCallback(() => {
    void ctxRef.current?.resume();
  }, []);

  const retryMic = () => setMicAttempt((n) => n + 1);

  const trustElevenLabs = async () => {
    setNote(null);
    try {
      if (!await voices.trust() || !alive.current) return;
      playerRef.current?.resetPrivacyFallback();
      setLocalFallbackReason(null);
      useApp.getState().toast(t("voice.trustElevenLabsSaved"), "ok");
    } catch (err) {
      if (alive.current) setNote(err instanceof Error ? err.message : t("settings.saveFailed"));
    }
  };

  const phase: Phase = waiting ? "waiting" : over && !busy ? "listening" : speaking ? "speaking" : transcribing || sending || awaitingReply || running ? "thinking" : muted ? "muted" : hearing ? "listening" : "ready";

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
    bargeInHolding, overVoice,
    level,
    transcribing,
    hasSpoken,
    failedMessage, retrySend,
    files, setFiles,
    speechLanguage, chooseSpeechLanguage,
    caption,
    note,
    localFallbackReason,
    trustElevenLabs,
    trustingElevenLabs: voices.trusting,
    voice,
    compatibleVoices: voices.compatibleVoices,
    phase,
    approval, question, permission,
    prompt,
    excludedPreviews, toggleExcludedPreview,
    decide, decisionBusy,
    speaking,
    connect,
    link,
    dictating: screen.dictating, stopDictating: screen.stopDictating,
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
    chooseVoice: voices.chooseVoice,
    resumeAudio,
    retryMic,
  };
}
