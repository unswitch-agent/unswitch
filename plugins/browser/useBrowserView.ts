import { useEffect, useRef, useState } from "react";

// The regular chat event stream already holds one HTTP connection in every window.
// Keep one extra connection for frames per VM, even with multiple visible app windows.
// Only its owner reports presence. No credentials or page contents cross windows.
export function useBrowserView(scopeId: string | null) {
  const [owner, setOwner] = useState<string | null>(null);
  const move = useRef<() => void>(() => {});
  useEffect(() => {
    if (!scopeId) return;
    let release: (() => void) | undefined;
    let pending: AbortController | undefined;
    let delay: number | undefined;
    let disposed = false;
    const leave = () => {
      window.clearTimeout(delay);
      pending?.abort();
      pending = undefined;
      release?.();
      release = undefined;
      if (!disposed) setOwner(null);
    };
    const enter = (move: boolean) => {
      if (disposed || pending || document.visibilityState === "hidden") return;
      const locks = window.navigator.locks;
      if (!locks) {
        setOwner(scopeId);
        return;
      }
      const request = new AbortController();
      pending = request;
      const options = move ? { steal: true } : { signal: request.signal };
      void locks.request("unswitch-browser:" + scopeId, options, async () => {
        if (request.signal.aborted) return;
        setOwner(scopeId);
        await new Promise<void>(resolve => { release = resolve; });
      }).catch(() => {
        // Another window explicitly moved the view. Drop our stream and wait for a new claim.
        if (request.signal.aborted) return;
        if (release) leave();
        else setOwner(scopeId); // The browser may expose locks but deny access to storage.
      });
    };
    const show = () => enter(false);
    const onVisibility = () => document.visibilityState === "hidden" ? leave() : show();
    // Let the window where the chat is running subscribe first.
    if (window.navigator.locks && !document.hasFocus()) delay = window.setTimeout(show, 200);
    else show();
    move.current = () => { leave(); enter(true); };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", show);
    window.addEventListener("focus", show);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      leave();
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", show);
      window.removeEventListener("focus", show);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [scopeId]);

  return { ownsView: !!scopeId && owner === scopeId, moveHere: () => move.current() };
}
