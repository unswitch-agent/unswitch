import { useEffect, useRef } from "react";
import { openBlankTab, safeExternalUrl } from "@/lib/safeUrl";
import { useApp } from "@/lib/store";

/** Suspend voice during external sign-in and never navigate a popup for a stale plugin. */
export function usePluginSignIn(enabled: boolean, authorizing: boolean) {
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current++; }, [enabled]);
  useEffect(() => {
    if (!enabled || !authorizing || useApp.getState().voiceSuspendedByPlugin) return;
    useApp.getState().set({ voiceSuspendedByPlugin: true });
    return () => useApp.getState().set({ voiceSuspendedByPlugin: false });
  }, [enabled, authorizing]);

  return async (origin: string, start: () => Promise<{ authorizeUrl: string }>) => {
    if (!enabled) return;
    const request = ++attempt.current;
    const tab = openBlankTab();
    try {
      const { authorizeUrl } = await start();
      if (request !== attempt.current) {
        tab?.close();
        return;
      }
      const url = safeExternalUrl(authorizeUrl);
      if (!url || new URL(url).origin !== origin) {
        tab?.close();
        return { invalid: true } as const;
      }
      if (tab && !tab.closed) tab.location.href = url;
      return { url } as const;
    } catch (error) {
      tab?.close();
      throw error;
    }
  };
}
