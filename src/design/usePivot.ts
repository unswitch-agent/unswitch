import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const mix = (from: number, to: number, share: number) => from + (to - from) * share;
const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** How small the names of the other tabs are, and how much of their color stays. */
const REST = 0.42;
const FADE = 0.7;
const SETTLE_MS = 140;
const END_FADE = 32;
/** Empty parts of a page. Anywhere else a mouse selects text or drags a tile. */
const EMPTY = ".pivot-head, .page, .page-scroll, .page-hold, .page-view, .page-held, .page-head, .page-body, .page-foot, .uc-wall, .uc-wall-box";

interface PivotMotion {
  strip: RefObject<HTMLElement | null>;
  pages: RefObject<HTMLDivElement | null>;
  shapes: RefObject<HTMLDivElement | null>;
  /** Tabs that are at least partly on screen. */
  seen: readonly number[];
  /** The open page has had time to load, so the ones beside it can get ready. */
  settled: boolean;
}

/**
 * Moves the tabs. The pages scroll sideways on their own, so touch, trackpad and keyboard all work without a script.
 * This only follows that scroll: names grow and shrink, tiles and the shapes behind them move at their own speeds.
 */
export function usePivot({ index, count, layout, held = false, onSettle }: {
  index: number;
  count: number;
  layout: string;
  /** Something else moves the pages, and this only the names. */
  held?: boolean;
  onSettle: (index: number) => void;
}): PivotMotion {
  const strip = useRef<HTMLElement>(null);
  const pages = useRef<HTMLDivElement>(null);
  const shapes = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState<readonly number[]>([index]);
  const place = useRef({ index, widths: [] as number[], focused: -1, opened: false });
  const settle = useRef(onSettle);
  useLayoutEffect(() => { settle.current = onSettle; });

  const draw = useCallback(() => {
    const [box, row] = [pages.current, strip.current];
    const width = box?.clientWidth ?? 0;
    if (!box || !row || !width) return;
    const { widths, focused } = place.current;
    if (!widths.length) return;
    const at = clamp(box.scrollLeft / width, 0, widths.length - 1);
    const calm = still();
    const room = row.clientWidth;
    const gap = room < 560 ? 18 : 30;
    const names = [...row.querySelectorAll<HTMLElement>("[data-tab]")];
    let x = 0;
    const spots = widths.map((full, i) => {
      const near = 1 - clamp(Math.abs(i - at), 0, 1);
      // A long name on a small phone gets smaller, so it is still whole when its page is open.
      const scale = mix(REST, clamp((room - END_FADE) / (full || 1), REST, 1), near);
      const left = x;
      x += full * scale + gap;
      return { left, scale, near, width: full * scale };
    });
    // Names that don't fit fade out at the end, so the last one needs room to leave that part.
    const total = x - gap > room ? x - gap + END_FADE : x - gap;
    row.toggleAttribute("data-fades", total > room);
    const from = Math.floor(at);
    const current = spots[from]?.left ?? 0;
    let shift = clamp(mix(current, spots[from + 1]?.left ?? current, at - from), 0, Math.max(0, total - room));
    const wanted = spots[focused];
    if (wanted) shift = clamp(shift, wanted.left + wanted.width - room, wanted.left);
    names.forEach((name, i) => {
      const spot = spots[i];
      if (!spot) return;
      name.style.transform = `translate3d(${(spot.left - shift).toFixed(1)}px, 0, 0) scale(${spot.scale.toFixed(4)})`;
      name.style.opacity = mix(FADE, 1, spot.near).toFixed(3);
    });
    for (const [i, page] of [...box.children].entries()) {
      if (held || !(page instanceof HTMLElement) || Math.abs(i - at) >= 1.2) continue;
      const off = calm ? 0 : (i - at) * width;
      for (const part of page.querySelectorAll<HTMLElement>("[data-depth]")) {
        const depth = Number(part.dataset.depth) || 0;
        part.style.translate = off ? `${(off > 0 ? off * depth : off * (0.2 - depth)).toFixed(1)}px` : "";
      }
    }
    for (const shape of shapes.current?.children ?? []) {
      if (shape instanceof HTMLElement) shape.style.transform = calm ? "" : `translate3d(${(-at * width * (Number(shape.dataset.speed) || 0)).toFixed(1)}px, 0, 0)`;
    }
    const next = [...new Set([Math.floor(at + 0.004), Math.ceil(at - 0.004)])];
    setSeen(was => was.length === next.length && next.every(i => was.includes(i)) ? was : next);
  }, [held]);

  // Before the first paint, and again when a name, the order or the room changes, the current page is put in place at once.
  useLayoutEffect(() => {
    const [box, row] = [pages.current, strip.current];
    if (!box || !row) return;
    const measure = () => {
      place.current.widths = [...row.querySelectorAll<HTMLElement>("[data-tab]")].map(name => name.offsetWidth);
      box.scrollTo?.({ left: place.current.index * box.clientWidth, behavior: "instant" });
      draw();
    };
    measure();
    const room = new ResizeObserver(measure);
    room.observe(box);
    for (const name of row.querySelectorAll("[data-tab]")) room.observe(name);
    return () => room.disconnect();
  }, [draw, layout]);

  // A link, the menu or the back button chose another tab. A far one arrives from the side it is on, without crossing the rest.
  useLayoutEffect(() => {
    const box = pages.current;
    const from = place.current.index;
    place.current.index = index;
    const width = box?.clientWidth ?? 0;
    if (!box || !width || Math.abs(box.scrollLeft / width - index) < 0.01) return;
    // A tile that grows into its page is the movement.
    const smooth = place.current.opened && !still() && !("opening" in document.documentElement.dataset);
    if (smooth && Math.abs(from - index) > 1) box.scrollTo({ left: (index + Math.sign(from - index) * 0.6) * width, behavior: "instant" });
    box.scrollTo({ left: index * width, behavior: smooth ? "smooth" : "instant" });
    draw();
  }, [index, count, draw]);

  useEffect(() => {
    const [box, row] = [pages.current, strip.current];
    if (!box || !row) return;
    place.current.opened = true;
    let frame = 0;
    let timer = 0;
    const settled = () => {
      const at = box.scrollLeft / (box.clientWidth || 1);
      const nearest = Math.round(at);
      // A finger is still holding the page between two tabs.
      if (Math.abs(at - nearest) > 0.02) { timer = window.setTimeout(settled, SETTLE_MS); return; }
      if (nearest !== place.current.index) settle.current(nearest);
    };
    const follow = () => {
      frame ||= requestAnimationFrame(() => { frame = 0; draw(); });
      window.clearTimeout(timer);
      timer = window.setTimeout(settled, SETTLE_MS);
    };
    const focus = (event: FocusEvent) => {
      const names = [...row.querySelectorAll("[data-tab]")];
      place.current.focused = event.type === "focusin" && event.target instanceof Element && event.target.matches(":focus-visible")
        ? names.findIndex(name => name.contains(event.target as Node)) : -1;
      draw();
    };
    let pressed: { x: number; left: number; time: number; moving: boolean } | null = null;
    const down = (event: PointerEvent) => {
      if (event.button || !(event.target instanceof Element)) return;
      // The pages follow a finger without a script. The names don't scroll, so there it needs one too.
      if (!row.contains(event.target) && !(event.pointerType === "mouse" && event.target.matches(EMPTY))) return;
      pressed = { x: event.clientX, left: box.scrollLeft, time: performance.now(), moving: false };
    };
    const move = (event: PointerEvent) => {
      if (!pressed) return;
      const by = event.clientX - pressed.x;
      if (!pressed.moving && Math.abs(by) > 7) { pressed.moving = true; box.dataset.dragged = ""; }
      if (pressed.moving) box.scrollLeft = pressed.left - by;
    };
    const up = (event: PointerEvent) => {
      const was = pressed;
      pressed = null;
      if (!was?.moving) return;
      const by = event.clientX - was.x;
      const width = box.clientWidth || 1;
      const turned = Math.abs(by) > width * 0.2 || Math.abs(by) / (performance.now() - was.time) > 0.5;
      const to = clamp(Math.round(was.left / width) - (turned ? Math.sign(by) : 0), 0, count - 1);
      delete box.dataset.dragged;
      box.scrollTo({ left: to * width, behavior: still() ? "instant" : "smooth" });
      // The same press must not also open the tab it started on.
      const swallow = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 60);
    };
    const root = box.parentElement ?? box;
    box.addEventListener("scroll", follow, { passive: true });
    row.addEventListener("focusin", focus);
    row.addEventListener("focusout", focus);
    root.addEventListener("pointerdown", down);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      box.removeEventListener("scroll", follow);
      row.removeEventListener("focusin", focus);
      row.removeEventListener("focusout", focus);
      root.removeEventListener("pointerdown", down);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [draw, count]);

  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(true), 700);
    return () => window.clearTimeout(timer);
  }, []);

  // Tiles that arrive after the page is in place start from where the scroll is now.
  useLayoutEffect(draw, [draw, seen, settled]);
  return { strip, pages, shapes, seen, settled };
}
