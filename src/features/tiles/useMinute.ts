import { useEffect, useState } from "react";

/** The time, kept right to the minute while something on screen depends on it. */
export function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(tick);
  }, []);
  return now;
}
