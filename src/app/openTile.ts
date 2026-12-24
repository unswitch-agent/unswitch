// A tile grows into the page it opens. Without motion, or where the browser has no such thing, the page just opens.
import type { MouseEvent } from "react";

const LONGEST_WAIT_MS = 400;
let arrived = () => {};

/** The page at a new address is on screen. */
export const pageArrived = () => arrived();

export function openTile(event: MouseEvent, go: (to: string) => void) {
  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
  const link = event.target.closest<HTMLAnchorElement>("a.uc-open");
  const tile = link?.closest(".uc-tile");
  if (!link || !tile || !document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  event.preventDefault();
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
