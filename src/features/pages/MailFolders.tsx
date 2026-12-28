// The folders of every mail account on the page. The menu shows the ones from last time at once and looks them up behind it.
import { Archive, ChevronDown, File, Folder, Inbox, Mails, Send, ShieldAlert, Star, Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { MailFolder, PageAccount } from "@shared/pages";
import { Button, Menu, MenuItem, MenuLabel, MenuSeparator, Spinner } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { pageApi } from "./pageApi";
import type { ShownAccount } from "./pageAccounts";
import { type PageT, usePageT } from "./usePageT";

const ICONS = { inbox: Inbox, starred: Star, drafts: File, sent: Send, archive: Archive, all: Mails, junk: ShieldAlert, trash: Trash2 };
const ORDER = ["inbox", "starred", "drafts", "sent", "archive", "all", "junk", "trash"];
export interface MailPlace { account: PageAccount; folder: MailFolder }
export const accountKey = (account: PageAccount) => JSON.stringify([account.app, account.accountId, account.connectedAt]);
export const folderName = ({ role, name }: MailFolder, t: PageT) => role ? t(`folder.${role}`) : name;

type Found = MailFolder[] | "wait" | "failed";
const rank = ({ role }: MailFolder) => role ? ORDER.indexOf(role) : ORDER.length;

/** Folders by account. `look` asks for the ones that aren't known yet. */
export function useFolders() {
  const [known, setKnown] = useState<Record<string, Found>>({});
  const look = (accounts: readonly PageAccount[], again = false) => {
    for (const account of accounts) {
      const key = accountKey(account);
      if (known[key] !== undefined && known[key] !== "failed" && !again) continue;
      if (known[key] === undefined || known[key] === "failed") setKnown(all => ({ ...all, [key]: "wait" }));
      const show = ({ folders }: { folders: MailFolder[] }) => setKnown(all => ({ ...all, [key]: folders.toSorted((a, b) => rank(a) - rank(b)) }));
      const ask = (kept: boolean) => pageApi.folders(account, kept);
      // Folders that are on screen stay there when the second look fails.
      void ask(!again || !Array.isArray(known[key])).then(found => { show(found); return found.kept && ask(false).then(show, () => undefined); }, () => setKnown(all => Array.isArray(all[key]) ? all : { ...all, [key]: "failed" }));
    }
  };
  return { of: (account: PageAccount) => known[accountKey(account)], look };
}
export type Folders = ReturnType<typeof useFolders>;

function Items({ found, onPick, onRetry, current, leave }: { found: Found | undefined; onPick: (folder: MailFolder) => void; onRetry: () => void; current?: string; leave?: (folder: MailFolder) => boolean }) {
  const app = useT(), t = usePageT();
  if (found === "failed") return <MenuItem onSelect={onRetry} hint={app("common.tryAgain")}>{t("mail.foldersFailed")}</MenuItem>;
  if (!found || found === "wait") return <MenuItem disabled icon={<Spinner className="size-4" />}>{t("mail.foldersWait")}</MenuItem>;
  const shown = leave ? found.filter(folder => !leave(folder)) : found;
  if (!shown.length) return <MenuItem disabled>{t("mail.moveNone")}</MenuItem>;
  return shown.map(folder => {
    const Icon = folder.role ? ICONS[folder.role] : Folder;
    return (
      <MenuItem key={folder.ref} icon={<Icon className="size-4 shrink-0" aria-hidden />} checked={folder.ref === current} onSelect={() => onPick(folder)}
        hint={folder.unread ? t("mail.folderUnread", { count: folder.unread }) : undefined}>
        <bdi className="[overflow-wrap:anywhere]">{folderName(folder, t)}</bdi>
      </MenuItem>
    );
  });
}

/** Says which folder is open, and opens another one. */
export function FolderMenu({ accounts, folders, place, onPlace }: { accounts: readonly ShownAccount[]; folders: Folders; place?: MailPlace; onPlace: (place?: MailPlace) => void }) {
  const t = usePageT();
  const several = accounts.length > 1;
  const inbox = t(several ? "mail.allInboxes" : "folder.inbox");
  const pick = (account: PageAccount, folder: MailFolder) => onPlace(folder.role === "inbox" && !several ? undefined : { account, folder });
  return (
    <Menu onOpenChange={open => { if (open) folders.look(accounts.map(item => item.known), true); }} contentClassName="w-72"
      trigger={<Button className="mail-folders min-h-11 max-w-56" icon={<Folder className="size-4 shrink-0" aria-hidden />}><span className="sr-only">{t("mail.folders")}: </span><bdi className="truncate">{place ? folderName(place.folder, t) : inbox}</bdi><ChevronDown className="size-4 shrink-0" aria-hidden /></Button>}>
      {several && <><MenuItem icon={<Inbox className="size-4 shrink-0" aria-hidden />} checked={!place} onSelect={() => onPlace(undefined)}>{inbox}</MenuItem><MenuSeparator /></>}
      {accounts.map(({ known, name }): ReactNode => {
        const here = place && accountKey(place.account) === accountKey(known);
        const found = folders.of(known);
        return (
          <div key={accountKey(known)} role="group" aria-label={name}>
            {several && <MenuLabel><bdi className="[overflow-wrap:anywhere]">{name}</bdi></MenuLabel>}
            <Items found={found} current={here ? place.folder.ref : !place && !several && Array.isArray(found) ? found.find(folder => folder.role === "inbox")?.ref : undefined} onRetry={() => folders.look([known])} onPick={folder => pick(known, folder)} />
          </div>
        );
      })}
    </Menu>
  );
}

/** Messages can't go to a folder that is only a view of others, or that the account fills by itself. */
const NOT_A_PLACE = new Set(["starred", "drafts", "sent", "all"]);

export function MoveMenu({ account, folders, from, onMove, trigger }: { account: PageAccount; folders: Folders; from?: string; onMove: (folder: MailFolder) => void; trigger: ReactNode }) {
  const t = usePageT();
  return (
    <Menu align="end" contentClassName="w-64" onOpenChange={open => { if (open) folders.look([account]); }} trigger={trigger}>
      <MenuLabel>{t("mail.move")}</MenuLabel>
      <Items found={folders.of(account)} onRetry={() => folders.look([account])} onPick={onMove}
        leave={folder => folder.ref === from || !from && folder.role === "inbox" || folder.role !== undefined && NOT_A_PLACE.has(folder.role)} />
    </Menu>
  );
}
