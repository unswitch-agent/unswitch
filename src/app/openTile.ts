// A tile grows into the page it opens. Without motion, or where the browser has no such thing, the page just opens.
import type { MouseEvent } from "react";

const LONGEST_WAIT_MS = 400;
let arrived = () => {};

/** The page at a new address is on screen. */
export const pageArrived = () => arrived();

/** The tile someone opens, and where it goes. Null for a press that is something else, such as one that opens a new window. */
export function pressedTile(event: MouseEvent): { link: HTMLAnchorElement; tile: HTMLElement } | null {
  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return null;
  // A row on a tile opens what it names. The rest of the tile opens its page.
  const link = event.target.closest<HTMLAnchorElement>("a.uc-open, a.uc-row-link");
  const tile = link?.closest<HTMLElement>(".uc-tile");
  return link && tile ? { link, tile } : null;
}

export function openTile(event: MouseEvent, go: (to: string) => void) {
  const pressed = pressedTile(event);
  if (!pressed) return;
  const { link, tile } = pressed;
  event.preventDefault();
  if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return go(link.pathname + link.search);
  const { top, right, bottom, left } = tile.getBoundingClientRect();
  const { dataset, style } = document.documentElement;
  style.setProperty("--tile", `inset(${top}px ${window.innerWidth - right}px ${window.innerHeight - bottom}px ${left}px round 4px)`);
  dataset.opening = "";
  void document.startViewTransition(() => new Promise<void>(done => {
    arrived = done;
    setTimeout(done, LONGEST_WAIT_MS);
    go(link.pathname + link.search);
  })).finished.finally(() => { delete dataset.opening; });
}
