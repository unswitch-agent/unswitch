// Mints short-lived session-bound tickets for <audio> playback without relying on cookie-only GET auth.

import { api } from "@/lib/api";
import { useCallback, useEffect, useRef, useState } from "react";

export function useAudioUrl(artifactId: string, enabled: boolean): { src: string | undefined; refresh: () => void } {
  const [src, setSrc] = useState<string | undefined>(undefined);
  const lastRefreshRef = useRef(0);
  const epochBoxRef = useRef({ value: 0 });

  const mint = useCallback(
    async (epoch: number) => {
      try {
        const { ticket } = await api.audioTicket(artifactId);
        if (epochBoxRef.current.value === epoch) {
          setSrc(`/api/artifacts/${encodeURIComponent(artifactId)}/audio?ticket=${encodeURIComponent(ticket)}`);
        }
      } catch {
        if (epochBoxRef.current.value === epoch) setSrc(undefined);
      }
    },
    [artifactId],
  );

  useEffect(() => {
    const box = epochBoxRef.current;
    const epoch = ++box.value;
    if (!enabled) {
      setSrc(undefined);
      return;
    }
    lastRefreshRef.current = Date.now();
    void mint(epoch);
    return () => {
      box.value++;
    };
  }, [enabled, mint]);

  const refresh = useCallback(() => {
    if (!enabled) return;
    // Throttle error-triggered refreshes so a genuinely missing recording cannot spin in a loop.
    const now = Date.now();
    if (now - lastRefreshRef.current < 5_000) return;
    lastRefreshRef.current = now;
    void mint(epochBoxRef.current.value);
  }, [enabled, mint]);

  return { src, refresh };
}
