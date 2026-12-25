import { useCallback, useMemo, useSyncExternalStore } from "react";

/** Whether the window fits a media query now. For what can't be decided in a style, such as which view a page opens in. */
export function useMedia(query: string): boolean {
  const media = useMemo(() => typeof window.matchMedia === "function" ? window.matchMedia(query) : undefined, [query]);
  const watch = useCallback((changed: () => void) => {
    media?.addEventListener("change", changed);
    return () => media?.removeEventListener("change", changed);
  }, [media]);
  return useSyncExternalStore(watch, () => media?.matches ?? false);
}
