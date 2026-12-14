import { useEffect, useRef } from "react";
import { openSignInTab, safeExternalUrl } from "@/lib/safeUrl";
import { useApp } from "@/lib/store";

/** Suspend voice during sign-in and open only a verified destination for the current attempt. */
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
    const { authorizeUrl } = await start();
    if (request !== attempt.current) return;
    const url = safeExternalUrl(authorizeUrl);
    if (!url || new URL(url).origin !== origin) return { invalid: true } as const;
    openSignInTab(url);
    return { url } as const;
  };
}
