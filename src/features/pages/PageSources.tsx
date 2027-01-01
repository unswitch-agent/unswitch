import { Plus, RefreshCw, SlidersHorizontal } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { CONNECTION_GROUPS } from "@shared/connection-requirements";
import { type AccountPage, KEEP_EVERYTHING, type Pages, type PageSource, pageTakes, sameCalendarTwice, sameMailboxTwice, samePageAccount } from "@shared/pages";
import type { Connection } from "@shared/types";
import { AppIcon } from "@/design/icons";
import { Button, buttonClass, Modal, Notice, StatusPill, Switch } from "@/design/ui";
import { consentControlId } from "@/features/connections/consentControls";
import { useConnectOrder, WHY_FIRST } from "@/features/connections/useConnectOrder";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { HeadButton } from "@/features/tiles/HeadButton";
import { useMinute } from "@/features/tiles/useMinute";
import { KeepMail, useKeptHere } from "./KeepMail";
import { lookAtPage, type ShownAccount, showOnPage, useLastLook, usePageAccounts } from "./pageAccounts";
import { usePageT } from "./usePageT";

const GROUPS = { calendar: CONNECTION_GROUPS.calendar, inbox: CONNECTION_GROUPS.email };
const WRAP = "h-auto! min-h-11 max-w-full py-2 whitespace-normal!";
const laterKey = (page: AccountPage) => `unswitch-${page}-later`;
const bothKey = (page: AccountPage) => `unswitch-${page}-both`;
const keyOf = ({ known }: ShownAccount) => JSON.stringify(known);
const needsSignIn = ({ conn, account, source }: ShownAccount) => conn.state !== "disabled" && (account.status !== "active" || source?.problem === "account");
const usable = ({ conn, account }: ShownAccount) => conn.state === "ready" && account.status === "active";
/** A direct account is entered again. A hosted one opens where its sign-in can be repaired. */
const connect = (conn: Connection, again = false) => useApp.getState().set({ connectApp: conn.app, connectAddAnother: again });
const twiceOn = (page: AccountPage, pages: Pages): readonly PageSource[] | undefined =>
  page === "calendar" ? sameCalendarTwice(pages.calendar.sources) : sameMailboxTwice(pages.inbox.sources);

/** What to connect, best choice first. */
function Choices({ page, title, children }: { page: AccountPage; title: string; children?: ReactNode }) {
  const t = useT();
  const connections = useApp(s => s.connections);
  const order = useConnectOrder(GROUPS[page]);
  const choices = order.flatMap(app => connections.find(item => item.app === app && !item.uninstalled && item.state === "needs-setup") ?? []);
  const linked = connections.some(item => pageTakes(page, item.app) && item.state !== "needs-setup");
  if (!choices.length) return null;
  return (
    <section>
      <h2 className="ui-heading">{title}</h2>
      {children}
      <ul className="mt-4 grid gap-2">
        {choices.map((conn, index) => {
          const why = index === 0 && !linked ? WHY_FIRST[conn.app] : undefined, first = !!why;
          return (
            <li key={conn.app} className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-3 bg-surface p-4">
              <AppIcon app={conn.app} size="lg" />
              <div className="min-w-0 flex-1 basis-56">
                <p className="flex flex-wrap items-center gap-2 row-title">{conn.name}{first && <StatusPill tone="accent" dot={false}>{t("common.recommended")}</StatusPill>}</p>
                <p className="mt-0.5 text-[0.875rem] text-ink-3">{t(why ?? `connections.description.${conn.app}`)}</p>
              </div>
              <Button variant={first ? "primary" : "secondary"} className={WRAP} aria-label={t("parts.connect.connect", { name: conn.name })} onClick={() => connect(conn)}>{t("connections.connect")}</Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function AccountRow({ item, children }: { item: ShownAccount; children: ReactNode }) {
  const t = useT();
  const locale = useLocale(), lastLook = useLastLook();
  const { conn, name, source } = item, looked = source && lastLook(source);
  const state = conn.state === "disabled" ? t("pages.isOff") : needsSignIn(item) ? t("connections.accountNeedsAttention")
    : looked ? t("pages.checked", { when: relativeTimeMidSentence(looked, locale) }) : undefined;
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <AppIcon app={conn.app} />
      <div className="min-w-0 flex-1 basis-44">
        <p className="row-title [overflow-wrap:anywhere]"><bdi>{name}</bdi></p>
        <p className="text-[0.875rem] text-ink-3">{[conn.name, state].filter(Boolean).join(" · ")}</p>
      </div>
      {needsSignIn(item) && <Button size="sm" onClick={() => connect(conn, conn.connector === "direct")}>{t("connections.reconnect")}</Button>}
      {children}
    </li>
  );
}

/** Accounts that are connected but not shown here yet. Showing one is a choice of its own, so nothing is read before it. */
function ShowHere({ page, accounts, onLater }: { page: AccountPage; accounts: ShownAccount[]; onLater?: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState<string>();
  const ready = accounts.filter(usable);
  const show = async (items: ShownAccount[], key: string) => {
    setBusy(key);
    await showOnPage(page, items, true);
    setBusy(undefined);
  };
  const several = ready.length > 1;
  return (
    <section data-hands="" aria-labelledby="show-here" className="mb-8 bg-surface p-5 sm:p-6" data-consent-control={consentControlId("account-read-page")}>
      <div className="flex items-start justify-between gap-4">
        <h2 id="show-here" className="ui-heading">{t(`pages.${page}.found`)}</h2>
        {onLater && <Button variant="ghost" className="-mt-1.5 -mr-2 min-h-11 shrink-0" disabled={!!busy} onClick={onLater}>{t("common.notNow")}</Button>}
      </div>
      <p className="mt-1 text-ink-2">{t("pages.foundBody")}</p>
      <ul className="mt-3 divide-y divide-line">
        {accounts.map(item => {
          const key = keyOf(item);
          return (
            <AccountRow key={key} item={item}>
              {usable(item) && <Button variant={several ? "secondary" : "primary"} className={WRAP} loading={busy === key} disabled={!!busy} aria-label={t(`pages.${page}.showNamed`, { name: item.name })} onClick={() => void show([item], key)}>{t("pages.showHere")}</Button>}
            </AccountRow>
          );
        })}
      </ul>
      {several && <Button variant="primary" className={`mt-3 ${WRAP}`} loading={busy === "all"} disabled={!!busy} onClick={() => void show(ready, "all")}>{t("pages.showAll", { count: ready.length })}</Button>}
    </section>
  );
}

/** The page before it has anything: show an account that is connected already, or connect one. */
export function PageStart({ page }: { page: AccountPage }) {
  const t = useT();
  const accounts = usePageAccounts(page);
  return (
    <div className="max-w-3xl">
      {accounts.length > 0 && <ShowHere page={page} accounts={accounts} />}
      <Choices page={page} title={t(accounts.length ? "pages.orConnect" : `pages.${page}.connect`)}>
        {!accounts.length && <p className="mt-1 text-sm text-ink-2">{t(`pages.${page}.connectBody`)}</p>}
      </Choices>
    </div>
  );
}

/** Every connected account with a switch, and the ones still to connect. */
function AccountsDialog({ page, onClose }: { page: AccountPage; onClose: () => void }) {
  const t = useT();
  const accounts = usePageAccounts(page);
  const [busy, setBusy] = useState<string>();
  const { busy: looking, update } = useUpdatePage(page);
  // The connect window opens over this one.
  const connecting = useApp(s => !!s.connectApp);
  const change = async (item: ShownAccount, on: boolean) => {
    setBusy(keyOf(item));
    await showOnPage(page, [item], on);
    setBusy(undefined);
  };
  if (connecting) return null;
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={t(`pages.${page}.manage`)} description={t("pages.direct")}
      footer={<>
        {accounts.some(item => item.source) && <Button className="mr-auto" loading={looking} disabled={looking} icon={<RefreshCw className="size-4" aria-hidden />} onClick={() => void update()}>{t("pages.checkNow")}</Button>}
        <Button variant="primary" onClick={onClose}>{t("common.done")}</Button>
      </>}>
      {accounts.length > 0 && (
        <ul className="mb-6 divide-y divide-line" data-consent-control={consentControlId("account-read-page")}>
          {accounts.map(item => (
            <AccountRow key={keyOf(item)} item={item}>
              <Switch checked={!!item.source} disabled={busy === keyOf(item) || !item.source && !usable(item)} onChange={on => void change(item, on)} label={t(`pages.${page}.showNamed`, { name: item.name })} />
              {page === "inbox" && item.source && <KeepMail item={item} alone={accounts.filter(({ source }) => source).length === 1} />}
              {page === "calendar" && item.source?.partial && <p className="basis-full text-[0.875rem] text-ink-3">{t("pages.calendar.partial")}</p>}
            </AccountRow>
          ))}
        </ul>
      )}
      <Choices page={page} title={t(accounts.length ? "pages.more" : `pages.${page}.connect`)} />
    </Modal>
  );
}

function Problem({ page, item, source }: { page: AccountPage; item: ShownAccount; source: PageSource }) {
  const t = useT();
  const locale = useLocale();
  const { problem } = source, checkedAt = useLastLook()(source);
  const [busy, setBusy] = useState(false);
  if (!problem) return null;
  const { conn, name } = item;
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    // The same notice stays when it fails again.
    await work().catch(() => undefined);
    setBusy(false);
  };
  const action = problem === "account" ? <Button size="sm" onClick={() => connect(conn, conn.connector === "direct")}>{t("connections.reconnect")}</Button>
    : problem === "permission" ? <Button size="sm" loading={busy} onClick={() => void run(() => showOnPage(page, [item], true))}>{t("pages.showAgain")}</Button>
      : problem === "off" ? <Link to={`/connections?details=${conn.app}`} className={buttonClass({ size: "sm" })}>{t("pages.openConnection")}</Link>
        : <Button size="sm" loading={busy} onClick={() => void run(() => lookAtPage(page, { force: true }))}>{t("common.tryAgain")}</Button>;
  return (
    <Notice tone="warn" className="mb-3 max-w-3xl flex-wrap" action={action}>
      <bdi>{t(`pages.problem.${problem}`, { name: name === conn.name ? name : `${name} (${conn.name})` })}</bdi>
      {checkedAt && problem !== "permission" && problem !== "off" ? ` ${t("pages.asOf", { when: relativeTimeMidSentence(checkedAt, locale) })}` : ""}
    </Notice>
  );
}

/** What needs the person's attention above the page. One account that fails never empties the others. */
function Notices({ page }: { page: AccountPage }) {
  const t = useT();
  const accounts = usePageAccounts(page);
  const pages = useApp(s => s.pages);
  const [both, setBoth] = useState(() => localStorage.getItem(bothKey(page)));
  const itemOf = (source: PageSource) => accounts.find(item => samePageAccount(item.known, source));
  const [first, second] = twiceOn(page, pages)?.map(itemOf) ?? [];
  // The app tells two accounts apart, unless they are in the same one.
  const called = (item: ShownAccount) => first?.conn.app === second?.conn.app ? item.name : item.conn.name;
  const pairKey = first && second && [keyOf(first), keyOf(second)].join();
  return (
    <div aria-live="polite">
      {pages[page].sources.map((source: PageSource) => { const item = itemOf(source); return item && <Problem key={keyOf(item)} page={page} item={item} source={source} />; })}
      {first && second && pairKey !== both && (
        <Notice className="mb-3 max-w-3xl">
          <p>{t(`pages.${page}.twice`, { first: called(first), second: called(second) })}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" className="h-auto! min-h-9 max-w-full whitespace-normal!" onClick={() => void showOnPage(page, [second], false)}>{t("pages.keepOne", { name: called(first) })}</Button>
            <Button size="sm" variant="ghost" onClick={() => { if (pairKey) localStorage.setItem(bothKey(page), pairKey); setBoth(pairKey ?? null); }}>{t("pages.keepBoth")}</Button>
          </div>
        </Notice>
      )}
    </div>
  );
}

/** Above a page that already has something: what needs attention, and connected accounts that could be here too. */
export function PageTop({ page }: { page: AccountPage }) {
  const [later, setLater] = useState(() => localStorage.getItem(laterKey(page)) ?? "");
  // Putting the offer aside covers the accounts it named. One connected afterwards is offered again.
  const offered = usePageAccounts(page).filter(item => !item.source && usable(item) && !later.includes(keyOf(item)));
  const putOff = () => {
    const next = [later, ...offered.map(keyOf)].join("\n");
    localStorage.setItem(laterKey(page), next);
    setLater(next);
  };
  return <><Notices page={page} />{offered.length > 0 && <div className="max-w-3xl"><ShowHere page={page} accounts={offered} onLater={putOff} /></div>}</>;
}

/** Longer than any account waits for its next look while its page is open, with room for a slow answer. */
const UP_TO_DATE = 7 * 60_000;
/** How many accounts the page shows, beside its title. When they were read is only said once that matters. It opens the list of them. */
export function PageAccounts({ page }: { page: AccountPage }) {
  const t = useT(), locale = useLocale(), now = useMinute(), lastLook = useLastLook();
  const [open, setOpen] = useState(false);
  const sources: readonly PageSource[] = useApp(s => s.pages[page].sources);
  if (!sources.length) return null;
  // The oldest look counts: everything on the page is at least that recent.
  const looked = sources.map(source => lastLook(source) ?? 0).filter(Boolean), oldest = Math.min(...looked);
  const fine = looked.length === sources.length && !sources.some(source => source.problem) && now - oldest < UP_TO_DATE;
  const read = fine ? t("pages.upToDate") : looked.length ? t("pages.checked", { when: relativeTimeMidSentence(oldest, locale) }) : null;
  return <>
    <button type="button" title={t(`pages.${page}.manage`)} onClick={() => setOpen(true)} className="-ml-1 inline-flex min-h-11 max-w-full items-center gap-2 rounded-sm px-1 text-left hover:text-ink">
      <span className="min-w-0">{[t(`pages.${page}.count`, { count: sources.length }), read].filter(Boolean).join(" · ")}</span><SlidersHorizontal className="size-4 shrink-0" aria-hidden />
    </button>
    {open && <AccountsDialog page={page} onClose={() => setOpen(false)} />}
  </>;
}

/** At the end of the inbox: how much more is here than the list, which is what a search finds without a connection. */
export function KeptHere() {
  const t = usePageT(), locale = useLocale(), kept = useKeptHere();
  const [open, setOpen] = useState(false);
  const count = kept.reduce((sum, item) => sum + item.count, 0);
  if (!count) return null;
  return <>
    <p className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-3">
      {t("mail.keep.here", { count, amount: count.toLocaleString(locale) })}
      {kept.some(item => item.amount !== KEEP_EVERYTHING) && <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>{t("mail.keep.more")}</Button>}
    </p>
    {open && <AccountsDialog page="inbox" onClose={() => setOpen(false)} />}
  </>;
}

/** The Inbox has no room for a button of its own beside its accounts, and they open the same list. */
export function AddCalendarButton() {
  const t = useT();
  const [open, setOpen] = useState(false);
  return <>
    <HeadButton icon={<Plus className="size-4" aria-hidden />} onClick={() => setOpen(true)}>{t("pages.calendar.add")}</HeadButton>
    {open && <AccountsDialog page="calendar" onClose={() => setOpen(false)} />}
  </>;
}

/** Reads every account on the page again, whatever its last time was. */
function useUpdatePage(page: AccountPage): { busy: boolean; update: () => Promise<void> } {
  const t = useT();
  const [busy, setBusy] = useState(false);
  return { busy, update: async () => {
    setBusy(true);
    await lookAtPage(page, { force: true }).catch(() => useApp.getState().toast(t(`pages.${page}.failed`), "bad"));
    setBusy(false);
  } };
}
