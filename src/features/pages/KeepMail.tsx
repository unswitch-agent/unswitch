// How much mail of an account is kept on this computer, to be read and searched without a connection. The choice is below
// each account in the window with the accounts, and the end of the inbox says how much is here.
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";
import { formatBytes } from "@shared/format";
import { isFreeToRead, KEEP_AMOUNTS, KEEP_EVERYTHING, type KeepAmount, type MailKept, MAX_PAGE_MESSAGES, samePageAccount } from "@shared/pages";
import { Choices, Notice } from "@/design/ui";
import { useLocale } from "@/lib/i18n";
import { registerLogoutCleanup, sameSession, useApp } from "@/lib/store";
import { useEachLook, useWhileSeen } from "./livePages";
import type { ShownAccount } from "./pageAccounts";
import { pageApi } from "./pageApi";
import { usePageT } from "./usePageT";

const useKept = create<{ kept: readonly MailKept[] }>(() => ({ kept: [] }));
registerLogoutCleanup(() => useKept.setState({ kept: [] }));
let turn = 0;
/** The answer to the last question counts, so a slow one can't take back a choice. */
async function ask(work: () => Promise<{ kept: MailKept[] }>) {
  const mine = ++turn, here = sameSession(), answer = await work();
  if (mine === turn && here()) useKept.setState(answer);
}
const askAgain = () => void ask(pageApi.kept).catch(() => undefined);

/** What a message takes before there are any to go by. */
const USUAL_BYTES = 32_000, ENOUGH = 50, OFTEN = 3_000;

function Amounts({ item, now }: { item: ShownAccount; now: MailKept }) {
  const t = usePageT(), locale = useLocale();
  const [failed, setFailed] = useState(false), [asked, setAsked] = useState<KeepAmount>();
  const free = isFreeToRead(item.known.app), number = (value: number) => value.toLocaleString(locale);
  const each = now.count >= ENOUGH && now.bytes ? now.bytes / now.count : USUAL_BYTES;
  const choose = async (amount: KeepAmount) => {
    setAsked(amount);
    setFailed(false);
    await ask(() => pageApi.keep(item.known, amount)).catch(() => setFailed(true));
    setAsked(undefined);
  };
  const hintOf = (amount: KeepAmount) => amount === KEEP_EVERYTHING ? t("mail.keep.most", { amount: number(100_000) })
    : !free && amount <= MAX_PAGE_MESSAGES ? t("mail.keep.listOnly") : t("mail.keep.size", { size: formatBytes(amount * each) });
  return (
    <div className="mt-2 grid gap-2 text-[0.875rem] text-ink-2">
      <p>{t("mail.keep.body")}</p>
      {!free && <p>{t("mail.keep.hosted")}</p>}
      <Choices compact label={`${t("mail.keep.title")}: ${item.name}`} disabled={asked !== undefined} value={String(asked ?? now.amount)}
        onChange={value => { const amount = KEEP_AMOUNTS.find(one => String(one) === value); if (amount !== undefined) void choose(amount); }}
        options={KEEP_AMOUNTS.map(amount => ({ value: String(amount), label: amount === KEEP_EVERYTHING ? t("mail.keep.everything") : t("mail.keep.newest", { amount: number(amount) }), hint: hintOf(amount) }))} />
      {failed && <Notice tone="warn">{t("mail.keep.failed")}</Notice>}
      <p className="text-ink-3">{t("mail.keep.foot")}</p>
    </div>
  );
}

/** Below an account's switch. `alone`: the only one here, so its choices are open from the start. */
export function KeepMail({ item, alone }: { item: ShownAccount; alone: boolean }) {
  const t = usePageT(), locale = useLocale();
  const now = useKept(s => s.kept).find(kept => samePageAccount(kept, item.known));
  const [open, setOpen] = useState(alone);
  // The number goes up while the person looks at it.
  useWhileSeen(askAgain, OFTEN);
  if (!now) return null;
  const { count, bytes, done, full, most } = now;
  const state = [bytes > 0 && t("mail.keep.now", { count, amount: count.toLocaleString(locale), size: formatBytes(bytes) }), full ? t("mail.keep.full") : !done && !most && t("mail.keep.coming")].filter(Boolean).join(". ");
  return (
    <div className="basis-full">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-11 w-full items-center gap-3 rounded-sm text-left hover:text-ink">
        <span className="min-w-0 flex-1">
          <span className="block ui-label">{t("mail.keep.title")}</span>
          {state && <span className="block text-[0.875rem] text-ink-3">{state}</span>}
        </span>
        <ChevronDown className={open ? "size-4 shrink-0 rotate-180" : "size-4 shrink-0"} aria-hidden />
      </button>
      {open && <Amounts item={item} now={now} />}
    </div>
  );
}

/** What is kept of the accounts on the page, as of the last look at them. */
export function useKeptHere(): readonly MailKept[] {
  const kept = useKept(s => s.kept), shown = useApp(s => s.pages.inbox.sources);
  useWhileSeen(askAgain);
  useEachLook(askAgain);
  return kept.filter(item => shown.some(source => samePageAccount(source, item)));
}
