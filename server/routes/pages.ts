// The Calendar, Inbox and Tasks pages (/api/pages). Showing an account there is a signed choice the vault keeps, see server/broker/page-reads.ts.
import { Hono, type Context } from "hono";
import { TASK_STATUSES } from "@unswitch/cards/tiles";
import { downloadName, MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { isMessageId } from "../../shared/mail-link.ts";
import { readEventChange, readMailChange, readOutgoingMail, readPictures } from "../../shared/page-changes.ts";
import { accountOnly, type AccountPage, type NothingNew, type PageAccount, type PageSource, SEEN_ON, type SeenOn } from "../../shared/pages.ts";
import { pictureKind } from "../files/picture-kind.ts";
import { refreshCalendar } from "../pages/calendar.ts";
import { changeEvent } from "../pages/event-changes.ts";
import { eventDetails } from "../pages/event-details.ts";
import { folderMessages, inboxFolders, linkedMessage, messageFile, openMessage, readAhead, refreshInbox, searchMail } from "../pages/inbox.ts";
import { changeMail, keepDraft, mailPictures, sendMail } from "../pages/mail-changes.ts";
import { keepOutgoing } from "../pages/outgoing-files.ts";
import { calendarShelf, inboxShelf, namedAccounts, type Shelf, showAccounts } from "../pages/shown-accounts.ts";
import { PageError } from "../pages/page-error.ts";
import { changeTask, chooseTasksNote, deleteTask, moveTasksToNote, newTask, putTaskBack, readNewTask, readTaskEdit, readTaskNote, setTask, tasksPage } from "../pages/tasks.ts";
import { readRemovedTask } from "../pages/todo-note.ts";
import { commitSignedBrokerAction } from "../security/gate.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { readUpload } from "./uploads.ts";
import { oneOf, parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;
export const pageRoutes = new Hono<{ Variables: { permissionUpdated?: boolean } }>();

type Look = { force?: boolean; seen?: SeenOn };
/** A page that shows accounts: how to change which ones, and how to look at them again. */
const accountPage = <S extends PageSource>(shelf: Shelf<S>, refresh: (userId: string, look?: Look) => Promise<{ sources: S[]; revision: number }>) => ({
  name: shelf.page, refresh, show: (accounts: PageAccount[], on: boolean) => showAccounts(shelf, uid, accounts, on),
});
const ACCOUNT_PAGES = [accountPage(calendarShelf, refreshCalendar), accountPage(inboxShelf, async (userId, look) => {
  const page = await refreshInbox(userId, look);
  // The person is looking at their mail, so what they open next can be there already. Anywhere else only shows the list.
  if ((look?.seen ?? "page") === "page") void readAhead(userId);
  return page;
})];
const pageOf = (c: Context) => ACCOUNT_PAGES.find(page => page.name === c.req.param("page"));

pageRoutes.put("/pages/:page/accounts", async c => {
  const page = pageOf(c);
  if (!page) return c.notFound();
  const body = await parseJsonObject(c);
  const accounts = namedAccounts(page.name, user(uid), body?.accounts);
  if (!body || typeof body.show !== "boolean" || !Array.isArray(body.accounts) || !accounts.length || accounts.length !== body.accounts.length)
    return c.json({ error: "That account is no longer connected." }, 400);
  await commitSignedBrokerAction(c);
  if (!c.get("permissionUpdated")) return c.json({ error: "The account changed. Try again." }, 409);
  page.show(accounts, body.show);
  return c.json(await page.refresh(uid));
});
pageRoutes.post("/pages/:page/refresh", async c => {
  const page = pageOf(c);
  if (!page) return c.notFound();
  const body = await parseJsonObject(c);
  const { sources, revision } = await page.refresh(uid, { force: body?.force === true, seen: oneOf(body?.seen, SEEN_ON) });
  // A window asks every minute and mostly has everything already.
  return c.json(body?.have === revision
    ? { revision, looked: sources.map(source => ({ ...accountOnly(source), checkedAt: source.checkedAt })) } satisfies NothingNew : { sources, revision });
});

async function reply(c: Context, work: () => Promise<unknown>) {
  try {
    return c.json(await work());
  } catch (err) {
    return c.json({ error: plainError(err) }, err instanceof PageError ? err.status : 400);
  }
}

pageRoutes.get("/pages/inbox/messages/:id", c => reply(c, () => openMessage(uid, c.req.param("id"))));
pageRoutes.get("/pages/inbox/messages/:id/files/:part", async c => {
  try {
    const { name, bytes } = await messageFile(uid, c.req.param("id"), c.req.param("part"));
    // A picture the message shows is told apart from a file by its bytes, never by what the sender called it.
    const picture = pictureKind(bytes);
    return c.body(new Uint8Array(bytes), 200, {
      "content-type": picture ?? "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(downloadName(name))}`,
    });
  } catch (err) {
    return c.json({ error: plainError(err) }, err instanceof PageError ? err.status : 400);
  }
});

/** One account that this page shows, or nothing. */
async function askedAccount(c: Context, page: AccountPage = "inbox") {
  const body = await parseJsonObject(c);
  return { body, account: namedAccounts(page, user(uid), [body?.account])[0] };
}
const isFolder = (value: unknown): value is string => typeof value === "string" && !!value && value.length <= 1_000 && !/\p{Cc}/u.test(value);
const noAccount = () => Promise.reject(new PageError(404, "That account is no longer connected."));
pageRoutes.post("/pages/inbox/folders", async c => {
  const { body, account } = await askedAccount(c);
  return reply(c, () => account ? inboxFolders(uid, account, body?.kept === true) : noAccount());
});
pageRoutes.post("/pages/inbox/folder", async c => {
  const { body, account } = await askedAccount(c);
  return reply(c, () => account && isFolder(body?.folder) ? folderMessages(uid, account, body.folder, body.due === true ? "due" : body.kept === true ? "kept" : "now") : noAccount());
});
/** In all accounts, or in the one folder that is open. */
pageRoutes.post("/pages/inbox/search", async c => {
  const { body, account } = await askedAccount(c), query = typeof body?.query === "string" ? body.query : "";
  if (body?.account === undefined) return reply(c, () => searchMail(uid, query));
  return reply(c, () => account && isFolder(body.folder) ? searchMail(uid, query, { account, folder: body.folder }) : noAccount());
});

pageRoutes.post("/pages/inbox/linked", async c => {
  const body = await parseJsonObject(c), messageId = body?.messageId;
  return reply(c, () => isMessageId(messageId) ? linkedMessage(uid, messageId) : Promise.reject(new PageError(400, "Say which message.")));
});

/** The rest of the event the person opened. */
pageRoutes.post("/pages/calendar/details", async c => {
  const { body, account } = await askedAccount(c, "calendar"), id = body?.id;
  return reply(c, () => account && typeof id === "string" ? eventDetails(uid, account, id) : noAccount());
});

/** Something the person clicked. The vault read the same signed words, and lets out what they say and nothing else. */
const clicked = <T>(path: string, read: (value: unknown) => T | undefined, work: (change: T) => Promise<unknown>) => pageRoutes.post(path, async c => {
  const change = read(await parseJsonObject(c));
  if (!change) return c.json({ error: "This change can't be read." }, 400);
  await commitSignedBrokerAction(c);
  if (!c.get("permissionUpdated")) return c.json({ error: "The account changed. Try again." }, 409);
  return reply(c, () => work(change));
});
/** A file on its way out. It goes nowhere until a signed message names it. */
pageRoutes.post("/pages/inbox/files", async c => {
  const upload = await readUpload(c, MAX_EMAIL_ATTACHMENT_BYTES);
  return "refused" in upload ? upload.refused : c.json(keepOutgoing(upload.data));
});
clicked("/pages/inbox/changes", readMailChange, change => changeMail(uid, change));
clicked("/pages/inbox/send", readOutgoingMail, mail => sendMail(uid, mail));
clicked("/pages/inbox/drafts", readOutgoingMail, mail => keepDraft(uid, mail));
clicked("/pages/inbox/pictures", readPictures, urls => mailPictures(urls));
clicked("/pages/calendar/changes", readEventChange, change => changeEvent(uid, change));

pageRoutes.get("/pages/tasks", c => reply(c, () => tasksPage(uid)));
pageRoutes.post("/pages/tasks", async c => {
  const task = readNewTask(await parseJsonObject(c));
  return reply(c, () => task ? newTask(uid, task) : Promise.reject(new PageError(400, "Write a task of up to 300 characters.")));
});
pageRoutes.post("/pages/tasks/move", c => reply(c, () => moveTasksToNote(uid)));
pageRoutes.post("/pages/tasks/restore", async c => {
  const body = await parseJsonObject(c), task = readRemovedTask(body), note = readTaskNote(body?.note);
  return reply(c, () => task && note ? putTaskBack(uid, note, task) : Promise.reject(new PageError(400, "Say which task.")));
});
pageRoutes.put("/pages/tasks/note", async c => {
  const body = await parseJsonObject(c);
  return reply(c, () => chooseTasksNote(uid, typeof body?.path === "string" ? body.path : ""));
});
pageRoutes.patch("/pages/tasks/:id", async c => {
  const body = await parseJsonObject(c), id = c.req.param("id"), note = readTaskNote(body?.note);
  const status = oneOf(body?.status, TASK_STATUSES), change = readTaskEdit(body);
  if (!note) return c.json({ error: "Say which note it is in." }, 400);
  return reply(c, () => status ? setTask(uid, { id, note }, status) : change ? changeTask(uid, { id, note }, change) : Promise.reject(new PageError(400, "Say what changed.")));
});
pageRoutes.delete("/pages/tasks/:id", async c => {
  const note = readTaskNote((await parseJsonObject(c))?.note);
  return reply(c, () => note ? deleteTask(uid, { id: c.req.param("id"), note }) : Promise.reject(new PageError(400, "Say which note it is in.")));
});
