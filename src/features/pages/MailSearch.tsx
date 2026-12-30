// Finding mail. Typing narrows the list on screen at once, and finds what is kept on this computer a moment later. Enter
// looks through the accounts, or the folder that is open.
import type { InboxMessage } from "@unswitch/cards/tiles";
import { Search, X } from "lucide-react";
import { afterChange, type MailChange } from "@shared/page-changes";
import { type MailFound, MAX_MAIL_QUERY, type PageAccount, type PageMessage, pageMessages, sameLetter, samePageAccount } from "@shared/pages";
import { Button, IconButton, Spinner, TextInput } from "@/design/ui";
import type { ShownAccount } from "./pageAccounts";
import { usePageT } from "./usePageT";

/** `tag` names the account when there are several. */
export interface Row { account: PageAccount; message: PageMessage; tag?: string }
export interface Found { rows: Row[]; busy?: true; missed: string[] }

const wordsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

/** Messages of a list that hold every word where the list shows it. */
export function matching(messages: readonly InboxMessage[], query: string): readonly InboxMessage[] {
  const words = wordsOf(query);
  if (!words.length) return messages;
  return messages.filter(message => {
    const text = [message.from, "address" in message ? message.address : "", message.subject, message.preview].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** What every account found, as one list with the newest first. */
export function foundRows(found: readonly MailFound[], accounts: readonly ShownAccount[]): Found {
  const nameOf = (account: PageAccount) => accounts.find(({ known }) => samePageAccount(known, account))?.name ?? "";
  const rows = new Map(found.flatMap(({ messages, problem: _problem, ...account }) => messages.map(message => [message.id, { account, message }] as const)));
  const list = pageMessages(found.map(({ problem: _problem, ...source }) => source), nameOf);
  return { rows: list.flatMap(({ id, tag }) => { const row = rows.get(id); return row ? [{ ...row, ...(tag ? { tag } : {}) }] : []; }), missed: found.filter(item => item.problem).map(nameOf) };
}

/** Two lists as one, the newest first. A message that is in two folders is in both under another name, and stays as the first list has it. */
export function together(first: readonly Row[], second: readonly Row[]): Row[] {
  const nameOf = ({ account, message }: Row) => JSON.stringify([account.app, account.accountId, sameLetter(message)]);
  const ids = new Set(first.map(row => row.message.id)), names = new Set(first.map(nameOf));
  const when = ({ message }: Row) => message.at ? Date.parse(message.at) : 0;
  return [...first, ...second.filter(row => !ids.has(row.message.id) && !names.has(nameOf(row)))].sort((a, b) => when(b) - when(a));
}

/** Rows as they are after a change. */
export const followed = (rows: readonly Row[], change: MailChange): Row[] => rows.flatMap(row => !samePageAccount(row.account, change.account) ? row : afterChange([row.message], change).map(message => ({ ...row, message })));

/** `near`: how many were found without asking an account. */
export function MailSearch({ query, folder, onType, onLook, found, near }: { query: string; folder: boolean; onType: (query: string) => void; onLook: (query: string) => void; found?: Found; near?: number }) {
  const t = usePageT(), ready = !!query.trim();
  return (
    <form role="search" className="mail-search" onSubmit={event => { event.preventDefault(); if (ready) onLook(query.trim()); }}>
      <Search className="size-4" aria-hidden />
      <TextInput type="text" inputMode="search" enterKeyHint="search" value={query} maxLength={MAX_MAIL_QUERY} aria-label={t("mail.search")} placeholder={t("mail.search")} onChange={event => onType(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape" && query) { event.stopPropagation(); onType(""); } }} />
      {query && <IconButton label={t("mail.searchClear")} onClick={() => onType("")}><X className="size-4" /></IconButton>}
      {ready && !found && <Button type="submit" size="sm">{t(folder ? "mail.searchFolder" : "mail.searchAll")}</Button>}
      {ready && !found && !!near && <p role="status">{t("mail.foundNear", { count: near })}</p>}
      {found && <p role="status">{found.busy ? <><Spinner className="size-4" />{t("mail.searching")}</> : t("mail.found", { count: found.rows.length })}</p>}
      {!!found?.missed.length && <p className="text-warn">{found.missed.some(Boolean) ? t("mail.searchMissed", { names: found.missed.join(", ") }) : t("mail.searchFailed")}</p>}
    </form>
  );
}
