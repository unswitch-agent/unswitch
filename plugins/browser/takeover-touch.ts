import type { InputEventItem } from "./takeover-input.ts";

/** How far a finger may stray and still be a tap, in pixels of this page. */
const TAP_SLOP = 10;
/** A finger held still this long takes hold of what is under it, for sliders and maps. */
const HOLD_MS = 450;

export interface TouchPoint {
  /** Which finger. */
  id: number;
  /** Where it is on this page. */
  x: number;
  y: number;
  /** Where that is on the site, from 0 to 1. */
  nx: number;
  ny: number;
  /** Pixels of the site for each pixel of this page. */
  scale: number;
}

/** One finger on the live view: tap to click, move to scroll, hold and move to drag. More fingers are left to the browser. */
export function createTouchInput(send: (item: InputEventItem, immediate: boolean) => void) {
  let touch: { start: TouchPoint; last: TouchPoint; as: "tap" | "scroll" | "drag"; hold: ReturnType<typeof setTimeout> } | undefined;

  const mouse = (action: "down" | "up" | "move", { nx, ny }: TouchPoint) =>
    send({ kind: "mouse", action, nx, ny, button: "left", ...(action === "move" ? { buttons: 1 } : {}), clickCount: 1, modifiers: 0 }, action !== "move");

  const finish = () => {
    clearTimeout(touch?.hold);
    touch = undefined;
  };

  return {
    down(point: TouchPoint) {
      if (touch) return;
      const started = { start: point, last: point, as: "tap" as "tap" | "scroll" | "drag", hold: setTimeout(() => {
        started.as = "drag";
        mouse("down", point);
      }, HOLD_MS) };
      touch = started;
    },
    move(point: TouchPoint) {
      if (point.id !== touch?.start.id) return;
      if (touch.as === "tap") {
        if (Math.hypot(point.x - touch.start.x, point.y - touch.start.y) < TAP_SLOP) return;
        clearTimeout(touch.hold);
        touch.as = "scroll";
      }
      if (touch.as === "drag") {
        touch.last = point;
        return mouse("move", point);
      }
      // The page follows the finger, and what the finger first touched is what scrolls.
      const dx = Math.round((touch.last.x - point.x) * point.scale), dy = Math.round((touch.last.y - point.y) * point.scale);
      if (!dx && !dy) return;
      touch.last = point;
      send({ kind: "wheel", nx: touch.start.nx, ny: touch.start.ny, dx, dy }, false);
    },
    up(point: TouchPoint) {
      if (point.id !== touch?.start.id) return;
      const { as, start } = touch;
      finish();
      if (as === "scroll") return;
      if (as === "tap") mouse("down", start);
      mouse("up", as === "tap" ? start : point);
    },
    /** The browser took the finger over, for example to zoom. Let go without a click. */
    cancel(id: number) {
      if (id !== touch?.start.id) return;
      const { as, last } = touch;
      finish();
      if (as === "drag") mouse("up", last);
    },
    dispose: finish,
  };
}
