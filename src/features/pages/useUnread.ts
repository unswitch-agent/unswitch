// The unread mail that is kept on this computer and that the list on the Inbox page is too short for.
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { MailChange } from "@shared/page-changes";
import { UNREAD_AT_ONCE } from "@shared/pages";
import { useEachLook } from "./livePages";
import { accountKey, type MailPlace } from "./MailFolders";
import { followed, foundRows, type Row } from "./MailSearch";
import type { ShownAccount } from "./pageAccounts";
import { pageApi } from "./pageApi";
import { askForMail } from "./underway";

/** The pause before this computer is asked, so typing doesn't ask for each letter. */
const PAUSE = 150;

/** `of`: the list and the words it is for. `more`: how many there are beyond these rows. */
interface Rest { of: string; rows: Row[]; more: number }
/** `narrowed`: only unread mail is shown. Until then, and without words, their number is enough. `list`: what the page has by itself. */
interface Wish { words: string; place?: MailPlace; narrowed: boolean; accounts: readonly ShownAccount[]; list: unknown }

export function useUnread({ words, place, narrowed, accounts, list }: Wish) {
  const of = JSON.stringify([place && [accountKey(place.account), place.folder.ref], words]), about = JSON.stringify([of, narrowed]);
  const [found, setFound] = useState<Rest>();
  const [wide, setWide] = useState({ about, most: UNREAD_AT_ONCE });
  /** Goes up when the account has done what the person asked for. */
  const [turn, setTurn] = useState(0);
  const asked = useRef(0), shows = accounts.length > 0, most = wide.about === about ? wide.most : UNREAD_AT_ONCE;
  const look = useEffectEvent(() => {
    const mine = ++asked.current;
    void askForMail(async (): Promise<Rest> => {
      const { found } = await pageApi.unread(words, narrowed || words ? most : 0, place && { account: place.account, folder: place.folder.ref });
      return { of, rows: foundRows(found.map(({ more: _more, ...item }) => item), accounts).rows, more: found.reduce((sum, { more }) => sum + more, 0) };
    }, (now, change) => ({ ...now, rows: followed(now.rows, change) })).then(next => { if (mine === asked.current) setFound(next); }, () => undefined);
  });
  useEffect(() => {
    if (!shows) return;
    const wait = setTimeout(() => look(), PAUSE);
    return () => clearTimeout(wait);
  }, [about, most, list, turn, shows]);
  useEachLook(() => { if (shows) setTurn(now => now + 1); });
  return {
    rest: found?.of === of ? found : undefined,
    follow: (changes: readonly MailChange[]) => setFound(was => was && { ...was, rows: changes.reduce(followed, was.rows) }),
    again: () => setTurn(now => now + 1),
    showMore: () => setWide({ about, most: most + UNREAD_AT_ONCE }),
  };
}

const idsOf = (messages?: readonly { id: string }[]) => messages?.map(({ id }) => id).join("\n");
/** The page's message box is about what is in view, so it is told each time a filter shows other messages than it knows. */
export function useTold<T extends { id: string }>(inView: readonly T[] | undefined, known: readonly { id: string }[] | undefined, tell: (messages: readonly T[]) => void) {
  const now = idsOf(inView), told = idsOf(known);
  const say = useEffectEvent(() => { if (inView) tell(inView); });
  useEffect(() => { if (now !== undefined && now !== told) say(); }, [now, told]);
}
