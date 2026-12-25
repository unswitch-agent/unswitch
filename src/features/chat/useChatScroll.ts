import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export type ScrollGlideMode = "stream" | "jump";

const STREAM_GLIDE_RATE = 10;
const JUMP_GLIDE_RATE = 15;
const SNAP_EPSILON_PX = 0.75;
const BOTTOM_THRESHOLD_PX = 72;
const MAX_FRAME_DT_SEC = 0.05;
// Leaves room for a new card's entrance animation, which starts it 6px low.
const REVIEW_TOP_GAP_PX = 12;
const REVIEW_END_PADDING_PX = 24;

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

export const PENDING_REVIEW = "[data-pending-review]";

/** Cards still waiting for a decision, in reading order. */
function pendingReviews(scroller: HTMLElement | null): { id: string; card: HTMLElement }[] {
  return [...(scroller?.querySelectorAll<HTMLElement>(PENDING_REVIEW) ?? [])]
    .map(card => ({ id: card.dataset.pendingReview ?? "", card }));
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
 * - Stops once at the top of a new review (`data-pending-review`) that is taller than the viewport,
 *   so its scope is read before its buttons.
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
  /** Reviews the reader has already been taken to, so later updates never pull them back up. */
  const seenReviewsRef = useRef(new Set<string>());
  /** The review whose top is in view now, and the scroll position that put it there. */
  const heldReviewRef = useRef<{ id: string; top: number } | null>(null);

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
    heldReviewRef.current = null;
    stickRef.current = false;
    setAtBottom(false);
  }, [stopGlide]);

  /** Follows the end from here on, past any review that is already on the page. */
  const followEnd = useCallback(() => {
    for (const { id } of pendingReviews(scroller.current)) seenReviewsRef.current.add(id);
    heldReviewRef.current = null;
    stickRef.current = true;
    setAtBottom(true);
  }, []);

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

  // While the reader is at the end, keep up with new content. A new review taller than the
  // viewport stops at its top instead. Jump to latest still goes to the end, and readers who
  // scrolled away stay where they are. When the view itself changes size, as a Canvas panel does,
  // the newest message just stays in sight.
  const follow = useCallback((resized = false) => {
    const el = scroller.current;
    if (!el) return;
    const reviews = pendingReviews(el);
    const held = heldReviewRef.current;
    if (held && !reviews.some(({ id }) => id === held.id)) {
      // Decided while its top was in view: pick up the rest of the reply, or the next review.
      heldReviewRef.current = null;
      stickRef.current = true;
      setAtBottom(true);
    }
    if (!stickRef.current) return;
    const review = reviews.find(({ id, card }) =>
      !seenReviewsRef.current.has(id) && card.getBoundingClientRect().height + REVIEW_END_PADDING_PX > el.clientHeight);
    if (!review || !el.clientHeight) return resized ? snapToEnd() : startGlide("stream");
    stopGlide();
    el.scrollTop += review.card.getBoundingClientRect().top - el.getBoundingClientRect().top - REVIEW_TOP_GAP_PX;
    seenReviewsRef.current.add(review.id);
    heldReviewRef.current = { id: review.id, top: el.scrollTop };
    stickRef.current = false;
    setAtBottom(false);
  }, [snapToEnd, startGlide, stopGlide]);

  // Instant snap on opening or switching conversations.
  useLayoutEffect(() => {
    seenReviewsRef.current.clear();
    heldReviewRef.current = null;
    stickRef.current = true;
    setAtBottom(true);
    snapToEnd();
  }, [chatId, loaded, snapToEnd]);

  // Runs after the snap above, so a chat that opens with a review waiting also starts at its top.
  useLayoutEffect(() => follow(), [chatId, contentKey, loaded, follow]);

  // Follow smooth height growth (line wraps, visual cards, code blocks, side-panel resize).
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const resized = el.clientHeight !== height;
      height = el.clientHeight;
      follow(resized);
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      observer.disconnect();
      stopGlide();
    };
  }, [follow, stopGlide, loaded]);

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
    // Showing a review reports a scroll too. That is not the reader heading for the end.
    if (heldReviewRef.current && Math.abs(el.scrollTop - heldReviewRef.current.top) < 2) return;
    heldReviewRef.current = null;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist >= BOTTOM_THRESHOLD_PX) {
      stickRef.current = false;
      setAtBottom(false);
    } else if (!stickRef.current) {
      followEnd();
    }
  }, [disengage, followEnd]);

  const jumpToLatest = useCallback(() => {
    followEnd();
    startGlide("jump");
  }, [followEnd, startGlide]);

  const followOnSend = useCallback(() => {
    followEnd();
    startGlide("jump");
  }, [followEnd, startGlide]);

  const readFrom = useCallback((element: HTMLElement) => {
    const el = scroller.current;
    if (!el) return;
    stopGlide();
    el.scrollTop += element.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
    // A card that is still waiting is held like one the chat stopped at, so deciding it resumes the reply.
    const id = element.dataset.pendingReview;
    if (id) seenReviewsRef.current.add(id);
    heldReviewRef.current = id ? { id, top: el.scrollTop } : null;
    stickRef.current = false;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_THRESHOLD_PX);
  }, [stopGlide]);

  return { scroller, atBottom, onScroll, jumpToLatest, followOnSend, readFrom };
}
