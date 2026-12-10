import { useEffect, useRef } from "react";

/**
 * Runs `load` on mount, whenever `deps` change, and whenever the browser tab
 * regains focus (and optionally becomes visible again). Passes an `isActive()`
 * guard so stale in-flight fetches never overwrite unmounted or superseded state.
 */
export function useFocusReload(
  load: (isActive: () => boolean, isInitial: boolean) => void | Promise<void>,
  deps: readonly unknown[],
  opts?: { onVisibility?: boolean },
): void {
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const onVisibility = Boolean(opts?.onVisibility);
  const d0 = deps[0];
  const d1 = deps[1];
  const d2 = deps[2];
  const d3 = deps[3];
  const dLen = deps.length;

  useEffect(() => {
    let active = true;
    const isActive = () => active;
    const trigger = (isInitial: boolean) => {
      if (!isInitial && onVisibility && document.visibilityState === "hidden") return;
      void loadRef.current(isActive, isInitial);
    };
    const onRefocus = () => trigger(false);
    trigger(true);
    window.addEventListener("focus", onRefocus);
    if (onVisibility) document.addEventListener("visibilitychange", onRefocus);
    return () => {
      active = false;
      window.removeEventListener("focus", onRefocus);
      if (onVisibility) document.removeEventListener("visibilitychange", onRefocus);
    };
  }, [onVisibility, d0, d1, d2, d3, dLen]);
}
