// Moves tiles by hand. A mouse drags one, a finger holds it for a moment first, and the others make room at once.
// A right click, or a hold that goes nowhere, opens the tile's options.
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import type { StartTile, StartTileName } from "@shared/start-layout";
import type { Room } from "@/features/scene/Room";
import { type Cell, pack } from "./pack";

const HOLD_TOUCH_MS = 360, HOLD_MOUSE_MS = 260;
/** A finger or mouse that has moved this far is not holding still. */
const SLOP = 8;
/** How close to the edge of the page a tile scrolls it, and how fast at most, in pixels a second. */
const EDGE = 84, FASTEST = 900;
/** How long another place has to be the best one before the others move. */
const DWELL_MS = 60;
/** These need a press for themselves. */
const CONTROLS = "input, textarea, select, [role=slider]";
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

interface Box { x: number; y: number; w: number; h: number }
interface Press { el: HTMLElement; id: number; touch: boolean; x: number; y: number; timer: number }
interface Carried extends Press { gx: number; gy: number; px: number; py: number; far: boolean; order: StartTile[]; want: number; since: number; at: number; frame: number }

export interface CarryOptions {
  wall: RefObject<HTMLUListElement | null>;
  /** Marks where the tile would land. */
  slot: RefObject<HTMLDivElement | null>;
  /** The tiles on the wall, in order. */
  tiles: readonly StartTile[];
  /** The lit themes move their tiles themselves. */
  room?: RefObject<Room | null>;
  /** Tells the wall where a tile is now, so it slides on from there. */
  placed: (name: string, at: DOMRect) => void;
  onMove: (order: readonly StartTile[], name: StartTileName) => void;
  onOptions: (tile: HTMLElement, name: StartTileName) => void;
}

/** `drawn` changes when the wall becomes another element: with the first tile, and with a theme that frames the page in another way. */
export function useCarry(drawn: string, options: CarryOptions) {
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });
  const { wall: wallRef } = options;

  useEffect(() => {
    const wall = wallRef.current;
    if (!drawn || !wall) return;
    let press: Press | null = null, carried: Carried | null = null, dropped = false;
    const nameOf = (el: HTMLElement) => latest.current.tiles.find(tile => tile.name === el.dataset.tile)?.name;
    const tileAt = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>(".start-tile") : null;
    const elements = () => new Map([...wall.querySelectorAll<HTMLElement>(":scope > .start-tile")].map(el => [el.dataset.tile, el]));

    const grid = () => {
      const { gridTemplateColumns, columnGap } = getComputedStyle(wall), columns = gridTemplateColumns.split(" ").map(Number.parseFloat);
      const unit = columns[0] || 1, gap = Number.parseFloat(columnGap) || 0, step = unit + gap;
      const toBox = ({ x, y, w, h }: Cell): Box => ({ x: x * step, y: y * step, w: w * step - gap, h: h * step - gap });
      return { unit, places: (order: readonly StartTile[]) => new Map(pack(order.map(tile => tile.size), columns.length).map((cell, i) => [order[i]!.name, toBox(cell)])) };
    };

    /** The press that ends a move must not also open the tile. */
    const swallowClick = () => {
      const swallow = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
      dropped = true;
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.setTimeout(() => { dropped = false; window.removeEventListener("click", swallow, { capture: true }); }, 80);
    };

    const arrange = ({ el, order }: Carried) => {
      const { room, tiles, slot } = latest.current, found = elements(), places = grid().places(order), home = grid().places(tiles);
      const name = nameOf(el), spot = name && places.get(name);
      if (slot.current && spot) {
        slot.current.hidden = false;
        Object.assign(slot.current.style, { width: `${spot.w}px`, height: `${spot.h}px`, transform: `translate(${wall.offsetLeft + spot.x}px, ${wall.offsetTop + spot.y}px)` });
      }
      if (room?.current) {
        room.current.arrange(new Map([...places].flatMap(([name, box]) => { const tile = found.get(name); return tile ? [[tile, box] as const] : []; })));
        return;
      }
      for (const [name, box] of places) {
        const tile = found.get(name), from = home.get(name);
        if (tile && from && tile !== el) tile.style.translate = `${box.x - from.x}px ${box.y - from.y}px`;
      }
    };

    const follow = (now: number) => {
      const c = carried;
      if (!c) return;
      c.frame = requestAnimationFrame(follow);
      const { room, tiles } = latest.current, dt = Math.min(0.05, Math.max(0.001, (now - c.at) / 1000)), scroller = wall.closest<HTMLElement>(".page-scroll");
      c.at = now;
      if (scroller && c.far) {
        const { top, bottom } = scroller.getBoundingClientRect(), low = bottom - (scroller.querySelector<HTMLElement>(".page-foot")?.offsetHeight ?? 0) / 2;
        const pull = c.py < top + EDGE ? (c.py - top) / EDGE - 1 : c.py > low - EDGE ? 1 - (low - c.py) / EDGE : 0;
        if (pull) scroller.scrollTop += Math.min(1, Math.max(-1, pull)) * FASTEST * dt;
      }
      const box = wall.getBoundingClientRect(), x = c.px - c.gx, y = c.py - c.gy, { unit, places } = grid(), name = nameOf(c.el);
      const mine = tiles.find(tile => tile.name === name), home = name && places(tiles).get(name);
      if (!mine || !home) { drop(false); return; }
      if (room?.current) room.current.carry(c.el, x, y, dt);
      else c.el.style.translate = `${x - box.left - home.x}px ${y - box.top - home.y}px`;
      if (!c.far) return;
      const cx = x - box.left + home.w / 2, cy = y - box.top + home.h / 2, others = c.order.filter(tile => tile !== mine), now2 = c.order.indexOf(mine);
      let best = now2, least = Infinity;
      for (let i = 0; i <= others.length; i++) {
        const spot = places(others.toSpliced(i, 0, mine)).get(mine.name);
        if (!spot) continue;
        // The place it has is a little better than any other, so a tile between two of them doesn't go back and forth.
        const away = Math.hypot(spot.x + spot.w / 2 - cx, spot.y + spot.h / 2 - cy) - (i === now2 ? unit * 0.22 : 0);
        if (away < least - 0.5) { least = away; best = i; }
      }
      if (best === now2) { c.want = -1; return; }
      if (best !== c.want) { c.want = best; c.since = now; return; }
      if (now - c.since < DWELL_MS) return;
      c.order = others.toSpliced(best, 0, mine);
      c.want = -1;
      arrange(c);
      navigator.vibrate?.(5);
    };

    const lift = (from: Press, px: number, py: number, far: boolean) => {
      window.clearTimeout(from.timer);
      press = null;
      const { left, top } = from.el.getBoundingClientRect(), { room, tiles } = latest.current;
      carried = { ...from, gx: from.x - left, gy: from.y - top, px, py, far, order: [...tiles], want: -1, since: 0, at: performance.now(), frame: 0 };
      wall.dataset.carrying = "";
      from.el.dataset.carried = "";
      room?.current?.lift(from.el);
      arrange(carried);
      try { wall.setPointerCapture(from.id); } catch { /* The finger may already be gone. */ }
      navigator.vibrate?.(12);
      carried.frame = requestAnimationFrame(follow);
    };

    function drop(keep: boolean) {
      const c = carried;
      if (!c) return;
      carried = null;
      cancelAnimationFrame(c.frame);
      swallowClick();
      const { room, tiles, slot, placed, onMove, onOptions } = latest.current, name = nameOf(c.el), changed = keep && c.far && c.order.some((tile, i) => tile !== tiles[i]);
      if (slot.current) slot.current.hidden = true;
      delete wall!.dataset.carrying;
      delete c.el.dataset.carried;
      if (room?.current) {
        room.current.drop(c.el);
        if (!changed) room.current.arrange(new Map([...grid().places(tiles)].flatMap(([key, box]) => { const tile = elements().get(key); return tile ? [[tile, box] as const] : []; })));
      } else for (const [key, tile] of elements()) {
        const { translate } = tile.style;
        if (key && changed) placed(key, tile.getBoundingClientRect());
        tile.style.translate = "";
        if (!changed && translate && !calm()) tile.animate?.([{ translate }, { translate: "0 0" }], { duration: 320, easing: "cubic-bezier(.16,.84,.24,1)" });
      }
      if (changed && name) onMove(c.order, name); else if (keep && !c.far && name) onOptions(c.el, name);
    }

    const down = (event: PointerEvent) => {
      if (event.button || event.ctrlKey || !event.isPrimary || carried) return;
      const el = tileAt(event.target);
      if (!el || !nameOf(el) || event.target instanceof Element && event.target.closest(CONTROLS)) return;
      const touch = event.pointerType !== "mouse", { clientX: x, clientY: y } = event;
      const next: Press = { el, id: event.pointerId, touch, x, y, timer: window.setTimeout(() => { if (press === next) lift(next, x, y, false); }, touch ? HOLD_TOUCH_MS : HOLD_MOUSE_MS) };
      press = next;
    };
    const cancel = () => { if (press) window.clearTimeout(press.timer); press = null; };
    const moved = (event: PointerEvent) => {
      if (carried) {
        if (event.pointerId !== carried.id) return;
        carried.px = event.clientX;
        carried.py = event.clientY;
        if (Math.hypot(event.clientX - carried.x, event.clientY - carried.y) > SLOP) carried.far = true;
        return;
      }
      if (!press || event.pointerId !== press.id || Math.hypot(event.clientX - press.x, event.clientY - press.y) < SLOP) return;
      // A finger that moves scrolls the page. A mouse has a wheel for that, so it takes the tile along.
      if (press.touch) cancel(); else lift(press, event.clientX, event.clientY, true);
    };
    const up = (event: PointerEvent) => {
      cancel();
      if (event.pointerId !== carried?.id) return;
      // Once a finger holds a tile, only its own end counts. The browser may give up the pointer before that.
      if (event.type === "pointercancel" && carried.touch) return;
      drop(true);
    };
    const touchMoved = (event: TouchEvent) => { if (carried) event.preventDefault(); };
    const touchEnded = (event: TouchEvent) => {
      if (carried?.touch) drop(true);
      // Otherwise the browser follows with a mouse press on the tile, which closes the options again.
      if (dropped && event.cancelable) event.preventDefault();
    };
    const menu = (event: MouseEvent) => {
      const el = tileAt(event.target), name = el && nameOf(el);
      if (!el || !name) return;
      event.preventDefault();
      // A held finger asks for a menu too, while it already holds the tile.
      if (carried || press?.touch) return;
      cancel();
      latest.current.onOptions(el, name);
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && carried) { event.preventDefault(); event.stopPropagation(); drop(false); } };

    wall.addEventListener("pointerdown", down);
    wall.addEventListener("contextmenu", menu);
    wall.addEventListener("touchmove", touchMoved, { passive: false });
    wall.addEventListener("touchend", touchEnded);
    wall.addEventListener("touchcancel", touchEnded);
    window.addEventListener("pointermove", moved);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("keydown", key, true);
    return () => {
      cancel();
      drop(false);
      wall.removeEventListener("pointerdown", down);
      wall.removeEventListener("contextmenu", menu);
      wall.removeEventListener("touchmove", touchMoved);
      wall.removeEventListener("touchend", touchEnded);
      wall.removeEventListener("touchcancel", touchEnded);
      window.removeEventListener("pointermove", moved);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("keydown", key, true);
    };
  }, [wallRef, drawn]);
}
