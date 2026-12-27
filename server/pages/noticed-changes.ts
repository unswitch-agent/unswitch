// Mail and calendars that were changed through this app: by a click on a page, by the assistant in a chat, or by a scheduled
// task. All of them reach an account through the broker client, which tells this file about every request that was answered.
// If a page shows that account, the page looks at it again, with its own permission. Nothing is read for any other account.
import type { AccountPage, PageAccount, PageSource } from "../../shared/pages.ts";
import { isRecord } from "../../shared/record.ts";
import { mailEffect } from "../broker/direct-effect.ts";
import { classifyAction, trustForSlug } from "../connectors/access.ts";
import { activeAccounts } from "../connectors/composio/account-routing.ts";
import { batchResults } from "../connectors/composio/batch-result.ts";
import { appForSlug } from "../connectors/composio/toolkits.ts";
import { isCalendarReadMethod } from "../connectors/direct/calendar-effect.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { refreshCalendar } from "./calendar.ts";
import { refreshInbox } from "./inbox.ts";
import { foldersChanged } from "./mail-store.ts";
import { calendarShelf, inboxShelf } from "./shown-accounts.ts";

const uid = LOCAL_USER;

/** Has the page look at the account again, if it shows it. */
function lookAgain(page: AccountPage, app: unknown, accountId: unknown) {
  const state = user(uid);
  const named = <S extends PageSource>(sources: S[]): PageAccount[] => sources.filter(source => source.app === app && source.accountId === accountId);
  if (page === "calendar") for (const account of named(calendarShelf.read(state))) refreshCalendar.changed(uid, account);
  else for (const account of named(inboxShelf.read(state))) {
    foldersChanged(state, account);
    refreshInbox.changed(uid, account);
  }
}

/** The page an action of a hosted app belongs to. Outlook has both, and its calendar actions say so in their names. */
const pageOf = (slug: string, app: string | undefined): AccountPage | undefined =>
  app === "google-calendar" || app === "outlook" && /EVENT|CALENDAR|MEETING/i.test(slug) ? "calendar" : app === "gmail" || app === "outlook" ? "inbox" : undefined;

function hosted(args: unknown, result: unknown) {
  const tools = isRecord(args) && Array.isArray(args.tools) ? args.tools.filter(isRecord) : [];
  const { connections, knownComposioToolkits } = user(uid);
  const calls = tools.map(({ tool_slug: slug, arguments: given, account, connected_account_id: id }) =>
    ({ slug: String(slug), args: isRecord(given) ? given : {}, account: typeof account === "string" ? account : typeof id === "string" ? id : undefined }));
  const done = batchResults(calls, isRecord(result) ? result.structured : undefined);
  for (const [index, { slug, args, account }] of calls.entries()) {
    const app = appForSlug(slug, knownComposioToolkits), page = pageOf(slug, app);
    // What nobody confirmed may have happened all the same.
    if (!page || done[index]?.status === "failed" || classifyAction(slug, args, trustForSlug(slug, knownComposioToolkits)).kind === null) continue;
    for (const { composioId } of activeAccounts(connections.find(item => item.app === app), account)) lookAgain(page, app, composioId);
  }
}

/** Messages with files on their way out, by transfer. The step that sends one doesn't name its account again. */
const sending = new Map<unknown, Record<string, unknown>>();

/** Told by the broker client after an account answered. */
export function noticeChange(method: string, request: Record<string, unknown>, result: unknown): void {
  const { app, accountId } = request;
  if (method === "direct.mailOp") {
    if (mailEffect(request.op) !== "read") lookAgain("inbox", app, accountId);
  } else if (method === "direct.macCalendarOp") {
    if (isRecord(request.mac) && request.mac.op !== "list" && request.mac.op !== "details") lookAgain("calendar", app, accountId);
  } else if (method === "direct.caldavOp") {
    if (!isCalendarReadMethod(String(request.method)) && isRecord(result) && result.ok === true) lookAgain("calendar", app, accountId);
  } else if (method === "composio.callTool") {
    if (request.name === "COMPOSIO_MULTI_EXECUTE_TOOL") hosted(request.args, result);
  } else if (method === "composio.transferBegin") {
    if (sending.size > 20) sending.clear();
    if (isRecord(request.plan)) sending.set(result, request.plan);
  } else if (method === "composio.transferStep" && request.action === "deliver") {
    const plan = sending.get(request.id);
    sending.delete(request.id);
    if (plan) lookAgain("inbox", plan.app, plan.accountId);
  }
}
