import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Copies text to the clipboard and exposes a transient `copied` flag that resets after `durationMs`
 * with automatic unmount cleanup.
 */
export function useCopyFeedback(durationMs = 2000): {
  copied: boolean;
  copy: (text: string) => Promise<boolean>;
  reset: () => void;
} {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reset = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(false);
  }, []);

  useEffect(() => reset, [reset]);

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      if (!text || !navigator.clipboard?.writeText) return false;
      try {
        await navigator.clipboard.writeText(text);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        setCopied(true);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, durationMs);
        return true;
      } catch {
        return false;
      }
    },
    [durationMs],
  );

  return { copied, copy, reset };
}
