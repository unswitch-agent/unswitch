// What the person just did with mail. The inbox shows it at once, and keeps showing it over whatever arrives until the app
// has it too: a page that was read a moment before knows nothing about it yet.
import { create } from "zustand";
import { afterChange, changesInbox, type MailChange } from "@shared/page-changes";
import { type InboxSource, samePageAccount } from "@shared/pages";
import { registerLogoutCleanup, useApp } from "@/lib/store";
import { pageApi } from "./pageApi";

/** `done`: the first inbox that has it. Until the account said yes there is none. */
interface Underway { change: MailChange; done?: number }
const useUnderway = create<{ all: readonly Underway[] }>(() => ({ all: [] }));
/** For answers that are on their way: every change that was made before they came. */
const awaited = new Set<MailChange[]>();
registerLogoutCleanup(() => { useUnderway.setState({ all: [] }); awaited.clear(); });

const waitsFor = (revision = 0) => ({ done = Infinity }: Underway) => revision < done;

/** The inbox as it is once everything the person did is done. */
export function useInbox(): readonly InboxSource[] {
  const { sources, revision } = useApp(s => s.pages.inbox);
  const own = useUnderway(s => s.all).filter(waitsFor(revision)).map(({ change }) => change).filter(changesInbox);
  if (!own.length) return sources;
  return sources.map(source => own.filter(({ account }) => samePageAccount(account, source))
    .reduce((now, change) => ({ ...now, messages: afterChange(now.messages, change) }), source));
}

/** Carries out one change. */
export async function changeMail(change: MailChange) {
  const one: Underway = { change };
  const put = (next?: Underway) => useUnderway.setState(({ all }) => {
    const waits = waitsFor(useApp.getState().pages.inbox.revision);
    return { all: all.flatMap(item => item === one ? next ?? [] : waits(item) ? item : []) };
  });
  useUnderway.setState(({ all }) => ({ all: [...all, one] }));
  for (const seen of awaited) seen.push(change);
  try {
    const answer = await pageApi.changeMail(change);
    put({ change, done: answer.revision });
    return answer;
  } catch (err) {
    put();
    throw err;
  }
}

/** Asks for messages. What the person does before the answer is there may be missing in it, so `apply` does it to the answer. */
export async function askForMail<T>(ask: () => Promise<T>, apply: (answer: T, change: MailChange) => T): Promise<T> {
  const seen = useUnderway.getState().all.flatMap(({ change, done }) => done === undefined ? [change] : []);
  awaited.add(seen);
  try {
    const answer = await ask();
    return seen.reduce(apply, answer);
  } finally { awaited.delete(seen); }
}
