// The accounts the person chose to show on the Calendar and Inbox pages, and what was last read from them. It goes away
// with the account, or as soon as the person stops showing it. Reading the accounts is in calendar.ts and inbox.ts.
import { isDeepStrictEqual } from "node:util";
import { type AccountPage, accountOnly, type CalendarSource, type InboxSource, PAGE_CATEGORY, pageAccount, type PageAccount, type Pages, pageTakes, type PageSource, samePageAccount } from "../../shared/pages.ts";
import type { DispatchPermission } from "../../shared/dispatch-permissions.ts";
import { isRecord } from "../../shared/record.ts";
import { emit, save, user, type UserState } from "../store/db.ts";
import { inboxLooked, keepInbox, keepOnly, mailBox } from "./mail-store.ts";

/** Where one page keeps its accounts. */
export interface Shelf<S extends PageSource> {
  page: AccountPage;
  read: (state: UserState) => S[];
  keep: (state: UserState, sources: S[]) => void;
  /** Notes when an account was read that has nothing new. Only in memory, because it isn't worth writing a file for. */
  looked: (state: UserState, source: S, at: number) => void;
  blank: (account: PageAccount) => S;
  shown: (sources: S[], revision: number) => Partial<Pages>;
}

/** Events are saved in the encrypted profile, so the calendar is there at once and without a connection. */
export const calendarShelf: Shelf<CalendarSource> = {
  page: "calendar",
  read: state => state.pages?.calendar?.sources ?? [],
  keep: (state, sources) => { state.pages = { ...state.pages, calendar: { sources } }; save(); },
  looked: (_state, source, at) => { source.checkedAt = at; },
  blank: account => ({ ...accountOnly(account), events: [] }),
  shown: (sources, revision) => ({ calendar: { sources, revision } }),
};

/** The profile saves which accounts to show, never a message or who wrote it. Mail has encrypted files of its own, see mail-store.ts. */
export const inboxShelf: Shelf<InboxSource> = {
  page: "inbox",
  read: state => (state.pages?.inbox ?? []).map(account => ({ ...inboxShelf.blank(account), ...mailBox(state, account).inbox })),
  keep: (state, sources) => {
    for (const source of sources) keepInbox(state, source);
    const accounts = sources.map(accountOnly);
    if (isDeepStrictEqual(accounts, state.pages?.inbox ?? [])) return;
    const mailKept = state.pages?.mailKept?.filter(item => accounts.some(account => samePageAccount(account, item)));
    state.pages = { ...state.pages, inbox: accounts, ...(mailKept ? { mailKept } : {}) };
    keepOnly(state, accounts);
    save();
  },
  looked: inboxLooked,
  blank: account => ({ ...accountOnly(account), messages: [] }),
  shown: (sources, revision) => ({ inbox: { sources, revision } }),
};

/** Goes up with every change of what a page shows. It starts with the clock, so it is never lower after a restart or for another profile. */
let revision = Date.now();
const revisions = new WeakMap<UserState, Record<AccountPage, number>>();
function revisionsOf(state: UserState) {
  const known = revisions.get(state) ?? { calendar: ++revision, inbox: revision };
  revisions.set(state, known);
  return known;
}
export const revisionOf = (state: UserState, page: AccountPage) => revisionsOf(state)[page];

export const shownPages = (state: UserState): Pages => ({
  calendar: { sources: calendarShelf.read(state), revision: revisionOf(state, "calendar") }, inbox: { sources: inboxShelf.read(state), revision: revisionOf(state, "inbox") },
});

function keep<S extends PageSource>(shelf: Shelf<S>, userId: string, sources: S[]) {
  const state = user(userId);
  shelf.keep(state, sources);
  revisionsOf(state)[shelf.page] = ++revision;
  emit(userId, { type: "page", page: shelf.shown(sources, revision) });
}

/** The same but for the moment it was read. That it was read at all still counts. */
const sameFinds = <S extends PageSource>({ checkedAt, ...a }: S, { checkedAt: before, ...b }: S) => !checkedAt === !before && isDeepStrictEqual(a, b);

/** Changes one account's entry, if the page still shows that account. With nothing new in it, nothing is saved or sent. */
export function update<S extends PageSource>(shelf: Shelf<S>, userId: string, account: PageAccount, change: (source: S) => S) {
  const state = user(userId), sources = shelf.read(state);
  const before = sources.find(source => samePageAccount(source, account));
  if (!before) return;
  const after = change(before);
  if (!sameFinds(after, before)) keep(shelf, userId, sources.map(source => source === before ? after : source));
  else if (after.checkedAt) shelf.looked(state, before, after.checkedAt);
}

export function connected(state: UserState, account: PageAccount) {
  const conn = state.connections.find(item => item.app === account.app);
  const found = conn?.accounts?.find(item => {
    const known = pageAccount(conn, item);
    return known && samePageAccount(known, account);
  });
  return { conn, account: found };
}

/** Accounts named by a request, as this app knows them. One it doesn't know, or that this page can't show, is left out. */
export function namedAccounts(page: AccountPage, state: UserState, value: unknown): PageAccount[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row: unknown): PageAccount[] => {
    if (!isRecord(row) || typeof row.app !== "string" || !pageTakes(page, row.app) || typeof row.accountId !== "string") return [];
    const account: PageAccount = { app: row.app, accountId: row.accountId, ...(typeof row.connectedAt === "number" ? { connectedAt: row.connectedAt } : {}) };
    return connected(state, account).account ? [account] : [];
  });
}

/** Called after the vault saved or removed the matching permission. */
export function showAccounts<S extends PageSource>(shelf: Shelf<S>, userId: string, accounts: readonly PageAccount[], show: boolean) {
  const sources = shelf.read(user(userId));
  const named = (source: PageAccount) => accounts.some(account => samePageAccount(source, account));
  keep(shelf, userId, show
    ? [...sources.map(source => named(source) ? { ...source, problem: undefined } : source), ...accounts.filter(account => !sources.some(source => samePageAccount(source, account))).map(shelf.blank)]
    : sources.filter(source => !named(source)));
}

/** Forgets every account that `stays` turns down on either page, and what was read from it. */
export function forgetAccounts(userId: string, stays: (page: AccountPage, source: PageSource) => boolean) {
  const forget = <S extends PageSource>(shelf: Shelf<S>) => {
    const sources = shelf.read(user(userId));
    const kept = sources.filter(source => stays(shelf.page, source));
    if (kept.length !== sources.length) keep(shelf, userId, kept);
  };
  forget(calendarShelf);
  forget(inboxShelf);
}

/** An account that was disconnected or replaced. One that only needs a new sign-in keeps its place. */
export function forgetDisconnected(userId: string) {
  const state = user(userId);
  forgetAccounts(userId, (_page, source) => !!connected(state, source).account);
}

/** Whether a saved permission is the choice to show accounts on this page. */
export const isPagePermission = (page: AccountPage, row: DispatchPermission) => row.reach === "pages" && row.category === PAGE_CATEGORY[page];
