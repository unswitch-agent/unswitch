// Which connected accounts the Calendar and Inbox pages can show, and which they do.
import { type AccountPage, PAGE_APPS, pageAccount, type PageAccount, type Pages, type PageSource, samePageAccount } from "@shared/pages";
import type { ConnectedAccount, Connection } from "@shared/types";
import { api } from "@/lib/api";
import { attempt, useApp } from "@/lib/store";

export interface ShownAccount { conn: Connection; account: ConnectedAccount; known: PageAccount; name: string; source?: PageSource }

export const setPage = <P extends AccountPage>(page: P, value: Pages[P]) => useApp.setState(s => ({ pages: { ...s.pages, [page]: value } }));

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
