// The Calendar, Inbox and Tasks pages (/api/pages). Showing an account there is a signed choice the vault keeps, see server/broker/page-reads.ts.
import { Hono, type Context } from "hono";
import { TASK_STATUSES } from "@unswitch/cards/tiles";
import { downloadName } from "../../shared/connector-files.ts";
import { readEventChange, readMailChange, readOutgoingMail, readPictures } from "../../shared/page-changes.ts";
import type { PageAccount, PageSource } from "../../shared/pages.ts";
import { pictureKind } from "../files/picture-kind.ts";
import { refreshCalendar } from "../pages/calendar.ts";
import { changeEvent } from "../pages/event-changes.ts";
import { folderMessages, inboxFolders, messageFile, openMessage, refreshInbox } from "../pages/inbox.ts";
import { changeMail, mailPictures, sendMail } from "../pages/mail-changes.ts";
import { calendarShelf, inboxShelf, namedAccounts, type Shelf, showAccounts } from "../pages/shown-accounts.ts";
import { PageError } from "../pages/page-error.ts";
import { changeTask, chooseTasksNote, deleteTask, newTask, readTaskEdit, setTask, tasksPage } from "../pages/tasks.ts";
import { commitSignedBrokerAction } from "../security/gate.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { oneOf, parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;
export const pageRoutes = new Hono<{ Variables: { permissionUpdated?: boolean } }>();

type Look = { force?: boolean; free?: boolean };
/** A page that shows accounts: how to change which ones, and how to look at them again. */
const accountPage = <S extends PageSource>(shelf: Shelf<S>, refresh: (userId: string, look?: Look) => Promise<{ sources: S[] }>) => ({
  name: shelf.page, refresh, show: (accounts: PageAccount[], on: boolean) => showAccounts(shelf, uid, accounts, on),
});
const ACCOUNT_PAGES = [accountPage(calendarShelf, refreshCalendar), accountPage(inboxShelf, refreshInbox)];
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
  return c.json(await page.refresh(uid, { force: body?.force === true, free: body?.free === true }));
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
async function askedAccount(c: Context) {
  const body = await parseJsonObject(c);
  return { body, account: namedAccounts("inbox", user(uid), [body?.account])[0] };
}
const noAccount = () => Promise.reject(new PageError(404, "That account is no longer connected."));
pageRoutes.post("/pages/inbox/folders", async c => {
  const { account } = await askedAccount(c);
  return reply(c, () => account ? inboxFolders(uid, account) : noAccount());
});
pageRoutes.post("/pages/inbox/folder", async c => {
  const { body, account } = await askedAccount(c);
  const folder = body?.folder;
  return reply(c, () => account && typeof folder === "string" && folder && folder.length <= 1_000 ? folderMessages(uid, account, folder) : noAccount());
});

/** Something the person clicked. The vault read the same signed words, and lets out what they say and nothing else. */
const clicked = <T>(path: string, read: (value: unknown) => T | undefined, work: (change: T) => Promise<unknown>) => pageRoutes.post(path, async c => {
  const change = read(await parseJsonObject(c));
  if (!change) return c.json({ error: "This change can't be read." }, 400);
  await commitSignedBrokerAction(c);
  if (!c.get("permissionUpdated")) return c.json({ error: "The account changed. Try again." }, 409);
  return reply(c, () => work(change));
});
clicked("/pages/inbox/changes", readMailChange, change => changeMail(uid, change));
clicked("/pages/inbox/send", readOutgoingMail, mail => sendMail(uid, mail));
clicked("/pages/inbox/pictures", readPictures, urls => mailPictures(urls));
clicked("/pages/calendar/changes", readEventChange, change => changeEvent(uid, change));

pageRoutes.get("/pages/tasks", c => reply(c, () => tasksPage(uid)));
pageRoutes.post("/pages/tasks", async c => {
  const body = await parseJsonObject(c);
  return reply(c, () => newTask(uid, typeof body?.title === "string" ? body.title : ""));
});
pageRoutes.put("/pages/tasks/note", async c => {
  const body = await parseJsonObject(c);
  return reply(c, () => chooseTasksNote(uid, typeof body?.path === "string" ? body.path : ""));
});
pageRoutes.patch("/pages/tasks/:id", async c => {
  const body = await parseJsonObject(c);
  const status = oneOf(body?.status, TASK_STATUSES), change = readTaskEdit(body);
  return reply(c, () => status ? setTask(uid, c.req.param("id"), status) : change ? changeTask(uid, c.req.param("id"), change) : Promise.reject(new PageError(400, "Say what changed.")));
});
pageRoutes.delete("/pages/tasks/:id", c => reply(c, () => deleteTask(uid, c.req.param("id"))));
