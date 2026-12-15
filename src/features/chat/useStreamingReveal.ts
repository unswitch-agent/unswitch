import { useEffect, useRef, useState } from "react";

/** Grace period after streaming completes so the last un-blurring words settle cleanly before unwrapping. */
export const STREAM_REVEAL_SETTLE_MS = 480;

/**
 * If a streaming message mounts with more than this many characters already present
 * (e.g., switching back into an in-progress chat), skip blurring the pre-existing prefix
 * and only un-blur newly arriving text.
 */
const PREEXISTING_PREFIX_THRESHOLD = 120;

/** Micro-stagger between words arriving in the same render burst (ms). */
const WORD_STAGGER_MS = 18;

/** Cap per-burst stagger so fast models never visibly lag behind the stream. */
const MAX_BURST_STAGGER_MS = 90;

export interface StreamRevealTracker {
  /** Whether the streaming optical-reveal wrapper should be active on this render. */
  active: boolean;
  /** Number of leading characters to render crisp immediately without un-blurring. */
  skipChars: number;
  /**
   * Claims the next sequential token slot during render and returns its frozen
   * animation delay (ms). Returning the exact same delay across re-renders prevents
   * CSS animations on already-mounted words from restarting or jittering.
   */
  claimDelay: (charOffset: number) => number | null;
  /** Advances the per-render character cursor and returns the starting offset of the segment. */
  advanceChars: (count: number) => number;
  /** Resets per-render traversal cursors at the start of a render pass. */
  beginRender: () => void;
}

/**
 * Splits a plain string into alternating non-whitespace tokens and whitespace runs,
 * preserving every space, tab, and newline verbatim for native wrapping and copy-paste.
 */
export function splitStreamTokens(text: string): { value: string; isWord: boolean }[] {
  const out: { value: string; isWord: boolean }[] = [];
  const re = /(\S+|\s+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const value = match[0];
    out.push({ value, isWord: !/^\s/.test(value) });
  }
  return out;
}

function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
}

/**
 * Coordinates smooth optical un-blur reveal for live-streaming Markdown replies:
 * - History messages (`streaming = false` from mount) never animate or allocate spans.
 * - Newly streamed words get a frozen micro-staggered blur-to-sharp reveal without
 *   re-animating previously revealed words when new deltas arrive.
 * - After streaming ends, spans stay mounted continuously (zero unmount flash) while the
 *   final words finish focusing, then unwrap cleanly back to native Markdown DOM
 *   (deferring if the user is actively selecting text).
 */
export function useStreamingReveal(text: string, streaming: boolean): StreamRevealTracker {
  const [prevStreaming, setPrevStreaming] = useState(streaming);
  const [settling, setSettling] = useState(false);

  const skipCharsRef = useRef<number>(
    streaming && text.length > PREEXISTING_PREFIX_THRESHOLD ? text.length : 0,
  );
  const committedTokensRef = useRef(0);
  const frozenDelaysRef = useRef<number[]>([]);
  const renderTokenIdxRef = useRef(0);
  const renderCharCursorRef = useRef(0);

  // Sync settling synchronously during render when `streaming` flips so active reveal
  // spans never unmount for a single intermediate frame before the settle grace period starts.
  if (streaming !== prevStreaming) {
    setPrevStreaming(streaming);
    if (streaming) {
      skipCharsRef.current = text.length > PREEXISTING_PREFIX_THRESHOLD ? text.length : 0;
      committedTokensRef.current = 0;
      frozenDelaysRef.current = [];
      setSettling(false);
    } else {
      setSettling(true);
    }
  }

  const active = streaming || settling;

  useEffect(() => {
    if (!settling) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleUnwrap = () => {
      timer = setTimeout(() => {
        if (hasActiveTextSelection()) {
          scheduleUnwrap();
          return;
        }
        setSettling(false);
        committedTokensRef.current = 0;
        frozenDelaysRef.current = [];
      }, STREAM_REVEAL_SETTLE_MS);
    };
    scheduleUnwrap();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [settling]);

  // Record how many animated tokens were rendered in this commit so the next burst starts its stagger cleanly.
  useEffect(() => {
    if (!active) return;
    if (renderTokenIdxRef.current > committedTokensRef.current) {
      committedTokensRef.current = renderTokenIdxRef.current;
    }
  });

  const trackerRef = useRef<StreamRevealTracker | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = {
      active,
      skipChars: skipCharsRef.current,
      beginRender: () => {
        renderTokenIdxRef.current = 0;
        renderCharCursorRef.current = 0;
      },
      advanceChars: (count: number) => {
        const start = renderCharCursorRef.current;
        renderCharCursorRef.current = start + count;
        return start;
      },
      claimDelay: (charOffset: number) => {
        if (charOffset < skipCharsRef.current) return null;
        const idx = renderTokenIdxRef.current++;
        const frozen = frozenDelaysRef.current;
        if (frozen[idx] !== undefined) return frozen[idx];
        const offsetInBurst = Math.max(0, idx - committedTokensRef.current);
        const delay = Math.min(offsetInBurst * WORD_STAGGER_MS, MAX_BURST_STAGGER_MS);
        frozen[idx] = delay;
        return delay;
      },
    };
  }
  trackerRef.current.active = active;
  trackerRef.current.skipChars = skipCharsRef.current;

  return trackerRef.current;
}
