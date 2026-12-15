// Phase 4 interruptible local voice barge-in controller for running desktop tasks.
// Security invariant (Rule 5): audio heard in barge-in mode can ONLY hold, stop, or redirect —
// it NEVER approves any card. Opening an approval card immediately invalidates `bargeInGen`,
// drops any in-flight barge-in clip/transcript, and releases any pending desktop hold.

import { isNoiseTranscript, isVoiceStopCommand } from "@shared/voice-barge-in";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ListenMode } from "./capture";
import { redirectVoiceTurn, setVoiceDesktopHold } from "./voiceApi";

const CLIENT_HOLD_SAFETY_MS = 5_500;

export interface DesktopBargeInController {
  bargeInMuted: boolean;
  setBargeInMuted: (muted: boolean | ((prev: boolean) => boolean)) => void;
  bargeInHolding: boolean;
  currentGen: () => number;
  invalidateBoundary: () => void;
  onSpeechStart: (mode: ListenMode) => void;
  onSpeechDiscard: (mode: ListenMode) => void;
  releaseHold: (opts?: { cancelActive?: boolean }) => void;
  handleTranscript: (opts: {
    text: string;
    capturedGen: number;
    onStop: () => void;
    onRedirectSent?: () => void;
    onError?: (err: unknown) => void;
  }) => Promise<"ignored" | "noise" | "stop" | "redirect">;
}

export function useDesktopBargeIn(params: {
  chatId: string | null;
  approvalId: string | undefined;
  alive: React.RefObject<boolean>;
}): DesktopBargeInController {
  const { chatId, approvalId, alive } = params;
  const [bargeInMuted, setBargeInMuted] = useState(false);
  const [bargeInHolding, setBargeInHolding] = useState(false);

  const chatIdRef = useRef(chatId);
  const approvalIdRef = useRef(approvalId);
  const holdActiveRef = useRef(false);
  const holdTimerRef = useRef<number | undefined>(undefined);
  const bargeInGenRef = useRef(0);
  chatIdRef.current = chatId;
  approvalIdRef.current = approvalId;

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== undefined) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = undefined;
    }
  }, []);

  const releaseHold = useCallback(
    (opts: { cancelActive?: boolean } = {}) => {
      clearHoldTimer();
      const wasHeld = holdActiveRef.current;
      holdActiveRef.current = false;
      if (alive.current) setBargeInHolding(false);
      const id = chatIdRef.current;
      if (id && (wasHeld || opts.cancelActive)) {
        void setVoiceDesktopHold(id, false, opts).catch(() => undefined);
      }
    },
    [alive, clearHoldTimer],
  );

  const invalidateBoundary = useCallback(() => {
    bargeInGenRef.current++;
    releaseHold();
  }, [releaseHold]);

  useEffect(() => {
    if (bargeInMuted) {
      bargeInGenRef.current++;
      releaseHold();
    }
  }, [bargeInMuted, releaseHold]);

  useEffect(() => {
    return () => {
      invalidateBoundary();
    };
  }, [invalidateBoundary]);

  const onSpeechStart = useCallback(
    (mode: ListenMode) => {
      if (mode !== "barge-in") return;
      const id = chatIdRef.current;
      if (!id || approvalIdRef.current) return;
      clearHoldTimer();
      holdActiveRef.current = true;
      if (alive.current) setBargeInHolding(true);
      void setVoiceDesktopHold(id, true).catch(() => undefined);
      holdTimerRef.current = window.setTimeout(() => {
        holdTimerRef.current = undefined;
        if (holdActiveRef.current) {
          holdActiveRef.current = false;
          if (alive.current) setBargeInHolding(false);
          const curId = chatIdRef.current;
          if (curId) void setVoiceDesktopHold(curId, false).catch(() => undefined);
        }
      }, CLIENT_HOLD_SAFETY_MS);
    },
    [alive, clearHoldTimer],
  );

  const onSpeechDiscard = useCallback(
    (mode: ListenMode) => {
      if (mode !== "barge-in") return;
      releaseHold();
    },
    [releaseHold],
  );

  const handleTranscript = useCallback(
    async (opts: {
      text: string;
      capturedGen: number;
      onStop: () => void;
      onRedirectSent?: () => void;
      onError?: (err: unknown) => void;
    }): Promise<"ignored" | "noise" | "stop" | "redirect"> => {
      const id = chatIdRef.current;
      // Rule 5 boundary guard: if an approval card opened or mode changed while Whisper transcribed,
      // drop the barge-in transcript completely — it can NEVER approve or affect the card.
      if (!id || !alive.current || opts.capturedGen !== bargeInGenRef.current || approvalIdRef.current) {
        releaseHold();
        return "ignored";
      }
      if (isNoiseTranscript(opts.text)) {
        releaseHold();
        return "noise";
      }
      if (isVoiceStopCommand(opts.text)) {
        releaseHold({ cancelActive: true });
        opts.onStop();
        return "stop";
      }
      clearHoldTimer();
      holdActiveRef.current = false;
      if (alive.current) setBargeInHolding(false);
      try {
        await redirectVoiceTurn(id, opts.text);
        opts.onRedirectSent?.();
        return "redirect";
      } catch (err) {
        void setVoiceDesktopHold(id, false).catch(() => undefined);
        opts.onError?.(err);
        return "ignored";
      }
    },
    [alive, clearHoldTimer, releaseHold],
  );

  return {
    bargeInMuted,
    setBargeInMuted,
    bargeInHolding,
    currentGen: () => bargeInGenRef.current,
    invalidateBoundary,
    onSpeechStart,
    onSpeechDiscard,
    releaseHold,
    handleTranscript,
  };
}
