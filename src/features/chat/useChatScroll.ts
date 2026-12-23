import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export type ScrollGlideMode = "stream" | "jump";

const STREAM_GLIDE_RATE = 10;
const JUMP_GLIDE_RATE = 15;
const SNAP_EPSILON_PX = 0.75;
const BOTTOM_THRESHOLD_PX = 72;
const MAX_FRAME_DT_SEC = 0.05;

/**
 * Computes one frame of a frame-rate-independent, critically-damped exponential
 * scroll glide toward `target` (zero bounce, zero overshoot, identical feel across
 * 60Hz and 120Hz displays).
 */
export function stepScrollGlide(
  current: number,
  target: number,
  dtSec: number,
  mode: ScrollGlideMode,
): { next: number; done: boolean } {
  const remaining = target - current;
  if (Math.abs(remaining) <= SNAP_EPSILON_PX) {
    return { next: target, done: true };
  }
  const dt = Math.min(Math.max(dtSec, 0.001), MAX_FRAME_DT_SEC);
  const rate = mode === "jump" ? JUMP_GLIDE_RATE : STREAM_GLIDE_RATE;
  const alpha = 1 - Math.exp(-rate * dt);
  const next = current + remaining * alpha;
  if (Math.abs(target - next) <= SNAP_EPSILON_PX) {
    return { next: target, done: true };
  }
  return { next, done: false };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export interface ChatScrollControls {
  scroller: RefObject<HTMLDivElement | null>;
  atBottom: boolean;
  onScroll: () => void;
  /** Re-engages sticky follow and glides smoothly to the latest message. */
  jumpToLatest: () => void;
  /** Marks the user as sticking to the bottom when they send a new message. */
  followOnSend: () => void;
  /** Stops following and puts the top of this element in view, so a review is read from its start. */
  readFrom: (element: HTMLElement) => void;
}

/**
 * Manages pleasant, silky auto-scroll for a streaming conversation viewport:
 * - Snaps immediately on initial chat load or chat switch (never animates from top on open).
 * - Smoothly glides downward via a critically-damped rAF follower whenever new lines,
 *   cards, or height changes arrive while the reader is at the bottom.
 * - Yields control instantaneously on any upward user input (wheel, touch drag, scrollbar
 *   drag, or keyboard navigation) and never fights the reader.
 */
export function useChatScroll(chatId: string, loaded: boolean, contentKey: unknown): ChatScrollControls {
  const scroller = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);

  const stickRef = useRef(true);
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number | null>(null);
  const glideModeRef = useRef<ScrollGlideMode>("stream");
  const lastAppliedTopRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);

  const stopGlide = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = null;
    lastFrameRef.current = null;
    lastAppliedTopRef.current = null;
  }, []);

  const disengage = useCallback(() => {
    const el = scroller.current;
    if (el && el.scrollHeight - el.clientHeight <= 2) return;
    stopGlide();
    stickRef.current = false;
    setAtBottom(false);
  }, [stopGlide]);

  const snapToEnd = useCallback(() => {
    stopGlide();
    const el = scroller.current;
    if (!el) return;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = maxTop;
  }, [stopGlide]);

  const startGlide = useCallback(
    (mode: ScrollGlideMode) => {
      const el = scroller.current;
      if (!el) return;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxTop - el.scrollTop <= SNAP_EPSILON_PX) {
        if (el.scrollTop !== maxTop) el.scrollTop = maxTop;
        stopGlide();
        return;
      }
      if (prefersReducedMotion() || typeof requestAnimationFrame !== "function") {
        el.scrollTop = maxTop;
        stopGlide();
        return;
      }
      // Upgrade to faster "jump" mode if requested; never downgrade an active jump to stream.
      if (rafRef.current === null || mode === "jump") {
        glideModeRef.current = mode;
      }
      if (rafRef.current !== null) return;

      lastFrameRef.current = null;
      lastAppliedTopRef.current = el.scrollTop;

      const tick = (now: number) => {
        rafRef.current = null;
        const node = scroller.current;
        if (!node || !stickRef.current) {
          stopGlide();
          return;
        }
        const target = Math.max(0, node.scrollHeight - node.clientHeight);
        const current = node.scrollTop;
        if (target <= current + SNAP_EPSILON_PX) {
          if (target > current) node.scrollTop = target;
          stopGlide();
          return;
        }
        const prev = lastFrameRef.current;
        const dtSec = prev === null ? 1 / 60 : (now - prev) / 1000;
        lastFrameRef.current = now;
        // Carry fractional progress across frames when the browser rounds
        // scrollTop. Otherwise a subpixel step can schedule itself forever.
        const position = Math.max(current, lastAppliedTopRef.current ?? current);
        const { next, done } = stepScrollGlide(position, target, dtSec, glideModeRef.current);
        lastAppliedTopRef.current = next;
        node.scrollTop = next;
        if (done) {
          stopGlide();
          return;
        }
        rafRef.current = requestAnimationFrame(tick);
      };

      rafRef.current = requestAnimationFrame(tick);
    },
    [stopGlide],
  );

  // Instant snap on opening or switching conversations.
  useLayoutEffect(() => {
    stickRef.current = true;
    setAtBottom(true);
    snapToEnd();
  }, [chatId, loaded, snapToEnd]);

  // On a short viewport, start with the scope of a new review in view. Jump to latest
  // still goes to the end, and readers who scrolled away stay where they are.
  useLayoutEffect(() => {
    if (!stickRef.current) return;
    const el = scroller.current;
    const card = el?.querySelector("[data-pending-permission]")?.getBoundingClientRect();
    if (el && card && el.clientHeight && card.height + 24 > el.clientHeight) {
      stopGlide();
      el.scrollTop += card.top - el.getBoundingClientRect().top - 8;
      stickRef.current = false;
      setAtBottom(false);
      return;
    }
    startGlide("stream");
  }, [contentKey, loaded, startGlide, stopGlide]);

  // Follow smooth height growth (line wraps, visual cards, code blocks, side-panel resize).
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      // When the view itself changes size, as a Canvas panel does, the newest message just stays in sight.
      const resized = el.clientHeight !== height;
      height = el.clientHeight;
      if (!stickRef.current) return;
      if (resized) snapToEnd();
      else startGlide("stream");
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      observer.disconnect();
      stopGlide();
    };
  }, [snapToEnd, startGlide, stopGlide, loaded]);

  // Detect active upward scroll intent immediately across wheel, touch, and keyboard.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) disengage();
    };
    const onTouchStart = (e: TouchEvent) => {
      touchStartYRef.current = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      const startY = touchStartYRef.current;
      const curY = e.touches[0]?.clientY;
      if (startY !== null && curY !== undefined && curY - startY > 6) {
        disengage();
      }
    };
    const onTouchEnd = () => {
      touchStartYRef.current = null;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "PageUp" || e.key === "Home" || e.key === "ArrowUp") {
        disengage();
      }
    };

    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("keydown", onKeyDown);
    };
  }, [disengage, loaded]);

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    // If the user dragged the scrollbar thumb or momentum scrolled upward against an active glide, yield immediately.
    if (rafRef.current !== null && lastAppliedTopRef.current !== null) {
      if (el.scrollTop < lastAppliedTopRef.current - 4) {
        disengage();
      }
      return;
    }
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist < BOTTOM_THRESHOLD_PX;
    stickRef.current = near;
    setAtBottom(near);
  }, [disengage]);

  const jumpToLatest = useCallback(() => {
    stickRef.current = true;
    setAtBottom(true);
    startGlide("jump");
  }, [startGlide]);

  const followOnSend = useCallback(() => {
    stickRef.current = true;
    setAtBottom(true);
    startGlide("jump");
  }, [startGlide]);

  const readFrom = useCallback((element: HTMLElement) => {
    const el = scroller.current;
    if (!el) return;
    stopGlide();
    el.scrollTop += element.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
    stickRef.current = false;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_THRESHOLD_PX);
  }, [stopGlide]);

  return { scroller, atBottom, onScroll, jumpToLatest, followOnSend, readFrom };
}
