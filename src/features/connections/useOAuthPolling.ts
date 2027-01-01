import { SIGN_IN_FOLLOW_MS } from "@shared/sign-in";
import { useEffect, useRef } from "react";

/** Most sign-ins are done by now. After that it asks less often, except when the person comes back. */
const QUICK_MS = 6 * 60_000;
const SLOWER = 5;

interface UseOAuthPollingOptions {
  active: boolean;
  onPoll: () => Promise<unknown> | unknown;
  onTimeout: () => void;
  intervalMs?: number;
  pollOnFocus?: boolean;
  resetKey?: string | number;
}

/** Polls an external OAuth/sign-in completion endpoint until timeout or deactivation. */
export function useOAuthPolling({
  active,
  onPoll,
  onTimeout,
  intervalMs = 3000,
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
    let turns = 0;
    const timer = window.setInterval(() => {
      const waited = Date.now() - started;
      if (waited > SIGN_IN_FOLLOW_MS) {
        window.clearInterval(timer);
        onTimeoutRef.current();
        return;
      }
      if (waited > QUICK_MS && ++turns % SLOWER) return;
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
  }, [active, intervalMs, pollOnFocus, resetKey]);
}
