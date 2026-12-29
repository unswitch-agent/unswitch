// What the app may read for a page of its own, such as Calendar, without the assistant and without a chat.
// The vault decides it from this list, so the page's name in a request can only narrow what is read.
import type { AppId } from "../../shared/types/policy-primitives.ts";
import { type AccountPage, PAGE_CATEGORY } from "../../shared/pages.ts";
import { isRecord } from "../../shared/record.ts";
import { digest, type ReadScope } from "./read-scopes.ts";

/** Where a saved row applies. Rows saved before this existed cover chats only, as their card said. */
export const EVERYWHERE = "everywhere", SCHEDULES = "schedules", PAGES = "pages";
export type Reach = typeof EVERYWHERE | typeof SCHEDULES | typeof PAGES;
/** A choice for schedules or for a page is kept apart, so changing what chats may read never touches it. */
export const apart = (reach?: string) => reach === SCHEDULES || reach === PAGES ? reach : null;

type Rule = { category: string; apps: Partial<Record<AppId, true | readonly string[]>> };

/**
 * The folders, headers of messages, and what is in one the person opens. `overview` and `download` are for the newest ones,
 * as many as the person wants to keep on this computer. `placement` only finds a folder, such as Trash.
 */
const MAIL = ["listFolders", "search", "read", "attachment", "placement", "overview", "download"] as const;

/** Apps that hold nothing but calendars need no list of operations. The others name each one. */
const RULES = {
  calendar: {
    category: PAGE_CATEGORY.calendar,
    apps: {
      "mac-calendar": true, "icloud-calendar": true, "caldav-calendar": true,
      "google-calendar": ["GOOGLECALENDAR_LIST_CALENDARS", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_EVENTS_GET"],
      outlook: ["OUTLOOK_LIST_EVENTS", "OUTLOOK_GET_USER_CALENDAR_EVENT"],
    },
  },
  inbox: {
    category: PAGE_CATEGORY.inbox,
    apps: {
      "imap-mail": MAIL, "icloud-mail": MAIL, "proton-mail": MAIL, "yahoo-mail": MAIL,
      gmail: ["GMAIL_LIST_LABELS", "GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"],
      outlook: ["OUTLOOK_LIST_MAIL_FOLDERS", "OUTLOOK_LIST_MESSAGES", "OUTLOOK_LIST_MAIL_FOLDER_MESSAGES", "OUTLOOK_GET_MESSAGE"],
    },
  },
} as const satisfies Record<AccountPage, Rule>;
type PageName = keyof typeof RULES;

const isPage = (value: string): value is PageName => Object.hasOwn(RULES, value);

/** The page a request says it is for. Scheduled tasks have IDs of their own that never start like this. */
export function pageOf(task?: string): PageName | undefined {
  const name = task && /^page-([a-z]+)\./.exec(task)?.[1];
  return name && isPage(name) ? name : undefined;
}

/** The account's read permission, narrowed to this page. Nothing when the page has no use for that app or operation. */
export function pageRead(page: PageName, read: ReadScope, operation?: string): ReadScope | undefined {
  const { category, apps }: Rule = RULES[page];
  const app = "app" in read.target && read.target.app !== "browser" && read.target.app !== "openbudget" && Object.hasOwn(apps, read.target.app)
    ? apps[read.target.app as AppId] : undefined;
  if (!app || (operation !== undefined && app !== true && !app.includes(operation))) return;
  return { ...read, scope: { ...read.scope, category } };
}

/** Reads the body of a signed "Show it here", or its opposite. Nothing when it names an account the vault doesn't know. */
export function pageChoice(page: string, body: unknown, card: (account: Record<string, unknown>) => ReadScope | undefined): { show: boolean; reads: ReadScope[] } | undefined {
  if (!isPage(page) || !isRecord(body) || typeof body.show !== "boolean" || !Array.isArray(body.accounts) || !body.accounts.length || body.accounts.length > 50) return;
  const { show, accounts } = body;
  const reads = accounts.flatMap((account: unknown) => {
    const read = isRecord(account) && typeof account.accountId === "string" && !/^(default|acct|alias):/.test(account.accountId)
      ? card({ app: account.app, fingerprint: digest(account.accountId), connectedAt: account.connectedAt }) : undefined;
    return read && pageRead(page, read) || [];
  });
  // Hiding an account that was replaced still has to work. Its old row is already useless.
  return show && reads.length !== accounts.length ? undefined : { show, reads };
}
