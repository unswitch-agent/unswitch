// Lifecycle effects for the Agent Activity right-hand column.
// Kept in a `.ts` module so leaf `.tsx` components remain free of `useEffect`.

import { useEffect, useRef, useState, type RefObject } from "react";
import type { ActivityFocus } from "@/lib/store";

export function useActivityPanelEffects(opts: {
  open: boolean;
  onClose: () => void;
  focus: ActivityFocus | null;
  chatId?: string;
  scrollerRef: RefObject<HTMLDivElement | null>;
  isRunning: boolean;
  itemCount: number;
}): { highlightedId: string | null } {
  const { open, onClose, focus, chatId, scrollerRef, isRunning, itemCount } = opts;
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const prevCountRef = useRef(itemCount);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Esc closes the slide-over sheet on narrow viewports (< lg) when no dialog is open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (typeof window !== "undefined" && window.innerWidth >= 1024) return;
      if (document.querySelector('[role="dialog"]')) return;
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Scroll to and briefly highlight a step/turn clicked from the main chat.
  useEffect(() => {
    if (!open || !focus || (chatId && focus.chatId !== chatId)) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const targetId = focus.stepId ?? focus.messageId;
    if (!targetId) return;

    const selector = focus.stepId
      ? `[data-activity-step="${focus.stepId}"]`
      : `[data-activity-message="${focus.messageId}"]`;
    const node = scroller.querySelector(selector);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    setHighlightedId(targetId);
    const timer = window.setTimeout(() => {
      setHighlightedId((curr) => (curr === targetId ? null : curr));
    }, 1600);
    return () => window.clearTimeout(timer);
  }, [open, focus, chatId, scrollerRef]);

  // Keep following new activity items while a run is streaming if the reader is near the bottom.
  useEffect(() => {
    const grew = itemCount > prevCountRef.current;
    prevCountRef.current = itemCount;
    if (!open || !isRunning || !grew) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (distance <= 96) {
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
      } else {
        scroller.scrollTop = scroller.scrollHeight;
      }
    }
  }, [open, isRunning, itemCount, scrollerRef]);

  return { highlightedId };
}

/** Tracks live elapsed milliseconds for a running step without causing idle re-renders. */
export function useLiveElapsedMs(active: boolean, startedAt?: number): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  const fallbackStartRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active) {
      fallbackStartRef.current = null;
      return;
    }
    if (startedAt === undefined && fallbackStartRef.current === null) {
      fallbackStartRef.current = Date.now();
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [active, startedAt]);

  if (!active) return undefined;
  const origin = startedAt ?? fallbackStartRef.current;
  return origin !== null ? Math.max(0, now - origin) : undefined;
}
