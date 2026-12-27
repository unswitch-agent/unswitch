// Which connected accounts the Calendar and Inbox pages can show, and which they do.
import { create } from "zustand";
import { type AccountPage, accountOnly, type LastLook, PAGE_APPS, pageAccount, type PageAccount, type Pages, type PageSource, samePageAccount, type SeenOn, withNewer } from "@shared/pages";
import type { ConnectedAccount, Connection } from "@shared/types";
import { api } from "@/lib/api";
import { attempt, sameSession, useApp } from "@/lib/store";

export interface ShownAccount { conn: Connection; account: ConnectedAccount; known: PageAccount; name: string; source?: PageSource }

const keyOf = (account: PageAccount) => JSON.stringify(accountOnly(account));
/** When each account was last read. It is apart from the pages, so a look without news only draws the words that say when. */
const useLooks = create<Record<string, number>>(() => ({}));
const noteLooks = (looked: readonly LastLook[]) => useLooks.setState(Object.fromEntries(looked.flatMap(({ checkedAt, ...account }) => checkedAt ? [[keyOf(account), checkedAt]] : [])));
export function useLastLook(): (source: PageSource) => number | undefined {
  const looks = useLooks();
  return source => Math.max(source.checkedAt ?? 0, looks[keyOf(source)] ?? 0) || undefined;
}

export function setPage<P extends AccountPage>(page: P, value: Pages[P]) {
  useApp.setState(s => ({ pages: withNewer(s.pages, { [page]: value }) }));
  noteLooks(value.sources);
}

/** Has the app read the accounts on this page again, all of them with `force` or else those that are due. */
export async function lookAtPage(page: AccountPage, options: { force?: true; seen?: SeenOn }) {
  const here = sameSession();
  const answer = await api.refreshPage(page, { ...options, have: useApp.getState().pages[page].revision });
  if (!here()) return;
  if ("sources" in answer) setPage(page, answer);
  else noteLooks(answer.looked);
}

export function pageAccounts(page: AccountPage, connections: readonly Connection[], sources: readonly PageSource[]): ShownAccount[] {
  return PAGE_APPS[page].flatMap(app => {
    const conn = connections.find(item => item.app === app);
    if (!conn || conn.uninstalled || conn.state === "needs-setup") return [];
    return (conn.accounts ?? []).flatMap(account => {
      const known = pageAccount(conn, account);
      if (!known) return [];
      return [{ conn, account, known, name: account.alias || account.label, source: sources.find(item => samePageAccount(item, known)) }];
    });
  });
}

export function usePageAccounts(page: AccountPage): ShownAccount[] {
  const connections = useApp(s => s.connections);
  const sources: readonly PageSource[] = useApp(s => s.pages[page].sources);
  return pageAccounts(page, connections, sources);
}

/** The person's choice, kept by the vault. The answer already has what was read. */
export async function showOnPage(page: AccountPage, accounts: readonly ShownAccount[], show: boolean): Promise<boolean> {
  const value = await attempt(() => api.showOnPage(page, accounts.map(item => item.known), show));
  if (value) setPage(page, value);
  return !!value;
}
