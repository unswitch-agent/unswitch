// What the window itself tells voice mode: whether it is in view, and the Space key.
import { useEffect, useLayoutEffect, useRef, useState } from "react";

function useLatest<T>(value: T) {
  const latest = useRef(value);
  useLayoutEffect(() => { latest.current = value; });
  return latest;
}

export function useInView(onHidden: () => void): boolean {
  const [visible, setVisible] = useState(() => !document.hidden), hide = useLatest(onHidden);
  useEffect(() => {
    const changed = () => {
      if (document.hidden) hide.current();
      setVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, [hide]);
  return visible;
}

/** Space, unless it is meant for something that has the focus. `onSpace` tells whether it was used. */
export function useSpaceKey(onSpace: () => boolean): void {
  const press = useLatest(onSpace);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, select, button, a, summary, [role="button"], [role="tab"], [contenteditable]:not([contenteditable="false"])')) return;
      if (press.current()) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [press]);
}
