// How often an account on a page is looked at again by itself. A window asks once a minute while it is visible. What is due
// is decided here, so two windows and a phone together ask an account no more often than one of them.
import type { SeenOn } from "../../shared/pages.ts";

const MINUTE = 60_000;
/**
 * A hosted account is read through Composio and counts against a monthly limit. A look takes one request for Gmail and for
 * Outlook, and for Google Calendar one and one more for each calendar that is switched on there. In view for eight hours on
 * all thirty days of a month that is at most 2,880 looks with the page itself open, or 960 with Start open. For a mailbox
 * these are its requests, and for a Google account with two calendars it is three times as many.
 */
const AGAIN: Record<SeenOn, { free: number; hosted: number }> = {
  page: { free: MINUTE, hosted: 5 * MINUTE },
  start: { free: MINUTE, hosted: 15 * MINUTE },
  elsewhere: { free: MINUTE, hosted: Infinity },
};
export const lookEvery = (seen: SeenOn, free: boolean) => AGAIN[seen][free ? "free" : "hosted"];

/** One that keeps failing is asked less and less often, up to this. */
const LONGEST_WAIT = 15 * MINUTE;
/** No clock ticks exactly once a minute. What is due within this is due now. */
const NEARLY = 5_000;

/** After a change an account gets this long to settle, so several changes in a row need one look. */
export const SETTLE_MS = 2_000;
/** Looks after changes that cost a request are at least this far apart. */
export const APART_MS = 30_000;

/** When each thing was last asked for, and how often in a row that failed. */
export class Pace {
  private readonly asked = new Map<string, { at: number; failed: number }>();

  /** `readAt`: when it was last read, for what was not asked for since the app started. Nothing means it is due. */
  due(key: string, every: number, now: number, readAt?: number): boolean {
    const { at = readAt, failed = 0 } = this.asked.get(key) ?? {};
    if (every === Infinity) return false;
    if (at === undefined || !failed && !readAt) return true;
    const passed = now - at, wait = failed ? Math.min(LONGEST_WAIT, MINUTE * 2 ** (failed - 1)) : 0;
    // A clock that was set back must not keep anything waiting.
    return passed < 0 || passed >= Math.max(every, wait) - NEARLY;
  }
  began(key: string, now: number) { this.asked.set(key, { at: now, failed: this.asked.get(key)?.failed ?? 0 }); }
  ended(key: string, ok: boolean) {
    const last = this.asked.get(key);
    if (last) last.failed = ok ? 0 : last.failed + 1;
  }
  forget(key: string) { this.asked.delete(key); }
}
