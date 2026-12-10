import { useEffect, useRef } from "react";

interface UseOAuthPollingOptions {
  active: boolean;
  onPoll: () => Promise<unknown> | unknown;
  onTimeout: () => void;
  intervalMs?: number;
  timeoutMs?: number;
  pollOnFocus?: boolean;
  resetKey?: string | number;
}

/** Polls an external OAuth/sign-in completion endpoint until timeout or deactivation. */
export function useOAuthPolling({
  active,
  onPoll,
  onTimeout,
  intervalMs = 3000,
  timeoutMs = 6 * 60_000,
  pollOnFocus = false,
  resetKey,
}: UseOAuthPollingOptions): void {
  const onPollRef = useRef(onPoll);
  const onTimeoutRef = useRef(onTimeout);
  onPollRef.current = onPoll;
  onTimeoutRef.current = onTimeout;

  useEffect(() => {
    if (!active) return;
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - started > timeoutMs) {
        window.clearInterval(timer);
        onTimeoutRef.current();
        return;
      }
      void onPollRef.current();
    }, intervalMs);

    if (!pollOnFocus) {
      return () => window.clearInterval(timer);
    }

    const onRefocus = () => {
      void onPollRef.current();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void onPollRef.current();
    };
    window.addEventListener("focus", onRefocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onRefocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, intervalMs, timeoutMs, pollOnFocus, resetKey]);
}
