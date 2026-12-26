// Asks the window someone is talking to for a few steps on Unswitch's own screens, and waits for its answer.
import type { ScreenReply, ScreenStep } from "../../shared/screen.ts";
import { emit, newId } from "../store/db.ts";

/** A page may have to load on the way. */
const PATIENCE = 20_000;
interface Waiting { userId: string; settle: (reply: ScreenReply | undefined) => void }
const waiting = new Map<string, Waiting>();

/** Nothing comes back when no window of this conversation is listening, or the turn was stopped. */
export function askWindow(userId: string, chatId: string, steps: readonly ScreenStep[], signal?: AbortSignal): Promise<ScreenReply | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  const id = newId("screen");
  return new Promise(resolve => {
    const settle = (reply?: ScreenReply) => {
      if (!waiting.delete(id)) return;
      clearTimeout(late);
      signal?.removeEventListener("abort", stopped);
      resolve(reply);
    };
    const stopped = () => settle();
    const late = setTimeout(stopped, PATIENCE);
    signal?.addEventListener("abort", stopped, { once: true });
    waiting.set(id, { userId, settle });
    emit(userId, { type: "screen", id, chatId, steps: [...steps] });
  });
}

/** The first window to answer counts. */
export function windowAnswered(userId: string, id: string, reply: ScreenReply): boolean {
  const asked = waiting.get(id);
  if (asked?.userId !== userId) return false;
  asked.settle(reply);
  return true;
}
