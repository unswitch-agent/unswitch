// What the Inbox page keeps between visits: encrypted, for the accounts on the page alone, and only while the mail is in a list.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { it, type TestContext } from "node:test";
import { ImapFlow } from "imapflow";
import { buildImapOptions } from "../server/broker/direct-mail-transport.ts";
import { searchMessages } from "../server/connectors/direct/imap-operations.ts";
import { findMail, followInLists, forgetMail, keepInbox, keepList, keepOnly, keepText, mailBox } from "../server/pages/mail-store.ts";
import { DATA_DIR, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { loadMailCache } from "../server/store/sealed-mail-cache.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import type { PageAccount, PageMessage } from "../shared/pages.ts";

const folder = join(DATA_DIR, "memory-index");
const files = () => existsSync(folder) ? readdirSync(folder).filter(name => name.startsWith("mail-")) : [];
const account = (accountId: string): PageAccount => ({ app: "imap-mail", accountId, connectedAt: 1 });
const message = (uid: number, over: Partial<PageMessage> = {}): PageMessage => ({ id: "id" + uid, ref: JSON.stringify(["INBOX", uid, "7"]), from: "Ana", subject: "Private dinner " + uid, ...over });
const text = (plain: string) => ({ plain, html: "", to: "", files: [] });

function profile(t: TestContext, accounts: PageAccount[]) {
  resetUser(LOCAL_USER);
  setSealingKey(randomBytes(32));
  const start = () => { resetUser(LOCAL_USER); user(LOCAL_USER).pages = { inbox: accounts }; return user(LOCAL_USER); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => { t.mock.timers.reset(); forgetMail(LOCAL_USER); setSealingKey(null); resetUser(LOCAL_USER); });
  return { state: start(), restart: start, written: () => t.mock.timers.tick(2_000) };
}

it("has the mail again after a restart, encrypted on the disk", t => {
  const one = account("one"), { state, restart, written } = profile(t, [one]);
  const mail = message(1), work = message(5, { ref: JSON.stringify(["Work", 5, "9"]) }), found = message(8, { ref: JSON.stringify(["Sent", 8, "9"]) });
  keepInbox(state, { ...one, messages: [mail], checkedAt: 5 });
  keepList(state, one, "Work", { messages: [work], checkedAt: 6 });
  keepList(state, one, null, { messages: [found] });
  for (const { ref, subject } of [mail, work, found]) keepText(state, one, ref, text("The text of " + subject));
  assert.deepEqual(files(), [], "written a moment later, once for all of it");
  written();
  assert.equal(files().length, 1);
  assert.doesNotMatch(readFileSync(join(folder, files()[0]!)).toString("latin1"), /Ana|dinner|Work/);
  const again = restart(), box = mailBox(again, one);
  assert.deepEqual([box.inbox, box.lists.get("Work")?.messages, box.texts.get(mail.ref)?.plain], [{ messages: [mail], checkedAt: 5 }, [work], "The text of Private dinner 1"]);
  assert.deepEqual([findMail(again, "id5")?.account, findMail(again, "id8"), box.texts.has(found.ref)], [one, undefined, false], "what a search found is for one visit");
});

it("goes away with the account, with the permission, and with the message", t => {
  const one = account("one"), two = account("two"), { state, written } = profile(t, [one, two]);
  for (const item of [one, two]) { keepInbox(state, { ...item, messages: [message(1), message(2)], checkedAt: 5 }); keepText(state, item, message(1).ref, text("Hello")); }
  written();
  assert.equal(files().length, 2);
  // Deleted in the mailbox, so its text goes too.
  keepInbox(state, { ...one, messages: [message(2)], checkedAt: 6 });
  assert.equal(mailBox(state, one).texts.size, 0);
  // Hidden or disconnected while a write was still waiting.
  keepOnly(state, [two]);
  written();
  assert.equal(files().length, 1);
  assert.equal(loadMailCache(DATA_DIR, JSON.stringify(one)), undefined);
  // A withdrawn permission leaves nothing but the reason.
  keepList(state, two, "Work", { messages: [message(5)] });
  keepInbox(state, { ...two, messages: [], problem: "permission" });
  assert.deepEqual([mailBox(state, two).lists.size, mailBox(state, two).texts.size], [0, 0]);
  forgetMail(LOCAL_USER);
  written();
  assert.deepEqual(files(), []);
});

it("starts over when a copy is damaged, moved from another account, or there is no key", t => {
  const one = account("one"), { state, restart, written } = profile(t, [one, account("two")]);
  t.mock.method(console, "warn", () => {});
  keepInbox(state, { ...one, messages: [message(1)], checkedAt: 5 });
  written();
  const [name] = files(), bytes = readFileSync(join(folder, name!));
  writeFileSync(join(folder, name!), bytes.fill(0, 60, 70));
  assert.equal(mailBox(restart(), one).inbox, undefined);
  assert.deepEqual(files(), [], "a copy that can't be trusted is deleted");
  setSealingKey(null);
  keepInbox(user(LOCAL_USER), { ...one, messages: [message(1)], checkedAt: 5 });
  written();
  assert.deepEqual(files(), [], "without a key it stays in memory");
});

it("follows a change in every list, and looks again where something may have arrived", t => {
  const gmail: PageAccount = { app: "gmail", accountId: "ca_gmail_primary" }, one = account("one"), { state } = profile(t, [gmail, one]);
  const refs = (item: PageAccount, name: string) => [mailBox(state, item).lists.get(name)?.messages.map(({ id, unread }) => id + (unread ? "*" : "")), mailBox(state, item).lists.get(name)?.checkedAt];
  const fill = (item: PageAccount) => { for (const name of ["Label_1", "Label_2", "TRASH"]) keepList(state, item, name, { messages: [message(1), message(2)], checkedAt: 9 }); };
  fill(gmail);
  followInLists(state, { account: gmail, do: "unread", refs: [message(1).ref] });
  assert.deepEqual(refs(gmail, "Label_2"), [["id1*", "id2"], 9]);
  followInLists(state, { account: gmail, do: "move", refs: [message(1).ref], from: "Label_1", to: "Label_2" });
  assert.deepEqual([refs(gmail, "Label_1"), refs(gmail, "Label_2")], [[["id2"], 0], [["id1*", "id2"], 0]]);
  followInLists(state, { account: gmail, do: "trash", refs: [message(2).ref] });
  assert.deepEqual([refs(gmail, "Label_2"), refs(gmail, "TRASH")], [[["id1*"], 0], [["id1*", "id2"], 0]]);
  fill(one);
  followInLists(state, { account: one, do: "archive", refs: [message(2).ref] });
  assert.deepEqual(refs(one, "Label_1"), [["id1"], 0]);
});

it("keeps what was used last, and no more than fits", t => {
  const one = account("one"), { state } = profile(t, [one]);
  keepInbox(state, { ...one, messages: Array.from({ length: 30 }, (_, uid) => message(uid)), checkedAt: 5 });
  for (let uid = 0; uid < 12; uid++) keepText(state, one, message(uid).ref, text("x".repeat(500_000)));
  assert.deepEqual([...mailBox(state, one).texts.keys()], [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(uid => message(uid).ref));
  keepText(state, one, message(20).ref, text("x".repeat(700_000)));
  assert.equal(mailBox(state, one).texts.has(message(20).ref), false, "a very long one is read each time");
  for (let index = 0; index < 12; index++) keepList(state, one, "Folder " + index, { messages: [] });
  assert.deepEqual([...mailBox(state, one).lists.keys()].at(0), "Folder 4");
});

/** A mail server on this computer with `count` messages. It answers a search on one line, as many do. */
async function mailServer(t: TestContext, count: number) {
  const first = 1_200_000, asked: string[] = [];
  const row = (seq: number) => `* ${seq} FETCH (UID ${first + seq} FLAGS (${seq % 2 ? "" : "\\Seen"}) INTERNALDATE "25-Dec-2026 09:30:00 +0000" ` +
    `ENVELOPE ("Fri, 25 Dec 2026 09:30:00 +0000" "Mail ${seq}" (("Ana" NIL "ana" "example.test")) NIL NIL (("Me" NIL "me" "example.test")) NIL NIL NIL "<${seq}@example.test>"))\r\n`;
  const server = createServer(socket => {
    socket.on("error", () => {}).write("* OK [CAPABILITY IMAP4rev1] Ready\r\n");
    createInterface(socket).on("line", line => {
      const [tag, command = "", ...rest] = line.split(" "), what = command === "UID" ? "UID " + rest.shift() : command;
      if (/SEARCH|FETCH/.test(what)) asked.push(`${what} ${rest.join(" ")}`);
      if (what === "CAPABILITY") socket.write("* CAPABILITY IMAP4rev1\r\n");
      else if (what === "SELECT" || what === "EXAMINE") socket.write(`* ${count} EXISTS\r\n* 0 RECENT\r\n* FLAGS (\\Seen)\r\n* OK [UIDVALIDITY 7] Ok\r\n* OK [UIDNEXT ${first + count + 1}] Ok\r\n`);
      else if (what === "UID SEARCH") socket.write("* SEARCH " + Array.from({ length: count }, (_, index) => first + index + 1).join(" ") + "\r\n");
      else if (what.endsWith("FETCH")) for (const range of rest[0]!.split(",")) {
        const [from = 0, to = from] = range.split(":").map(end => end === "*" ? count : Number(end) - (what === "FETCH" ? 0 : first));
        for (let seq = from; seq <= to; seq++) socket.write(row(seq));
      }
      else if (what === "LOGOUT") socket.write("* BYE Bye\r\n");
      socket.write(`${tag} OK Done\r\n`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  // The limits are the ones the app uses. Only the way to the server differs.
  const client = new ImapFlow({ ...buildImapOptions("imap-mail", { app: "imap-mail", id: "fixture", connectedAt: 1, email: "me@example.test", password: "fixture-password",
    mailProvider: "custom", imapHost: "imap.example.test", smtpHost: "smtp.example.test" }), host: "127.0.0.1", port, secure: false, doSTARTTLS: false });
  client.on("error", () => {});
  t.after(() => client.close());
  await client.connect();
  return { client, asked };
}

it("lists and searches a folder with 45,000 messages", { timeout: 20_000 }, async t => {
  const { client, asked } = await mailServer(t, 45_000);
  const newest = await searchMessages(client, { folder: "INBOX", limit: 50 });
  assert.deepEqual([newest.length, newest[0]?.uid, newest[0]?.subject, newest.at(-1)?.uid, newest[0]?.uidValidity], [50, 1_245_000, "Mail 45000", 1_244_951, "7"]);
  assert.deepEqual(asked.map(line => line.split(" (")[0]), ["FETCH 44951:*"], "the newest need no search");
  const unread = await searchMessages(client, { folder: "INBOX", limit: 20, unread_only: true });
  assert.deepEqual([unread.length, unread[0]?.uid, unread.at(-1)?.uid], [20, 1_245_000, 1_244_981]);
});

it("lists a short or empty folder", async t => {
  const few = await mailServer(t, 3), none = await mailServer(t, 0);
  assert.deepEqual((await searchMessages(few.client, { folder: "INBOX", limit: 50 })).map(({ uid }) => uid), [1_200_003, 1_200_002, 1_200_001]);
  assert.deepEqual(await searchMessages(none.client, { folder: "INBOX", limit: 50 }), []);
  assert.deepEqual(none.asked, []);
});

it("asks a mail server for every word", async () => {
  const asked: unknown[] = [];
  const client = Object.assign(Object.create(ImapFlow.prototype), { getMailboxLock: async () => ({ release() {} }), search: async (criteria: unknown) => { asked.push(criteria); return []; } });
  await searchMessages(client, { folder: "INBOX", limit: 50, words: ["ana", "menu", "eight"] });
  assert.deepEqual(asked, [{ text: "ana", or: [{ text: "menu", or: [{ text: "eight" }] }] }]);
});

it("lists a message whose date can't be read, among the others", async () => {
  // The IMAP library hands over such a date as the text it found.
  const row = (uid: number, date: unknown, internalDate?: unknown) => ({ uid, envelope: { date, subject: "Mail " + uid }, flags: new Set<string>(), internalDate });
  const arrived = new Date("2026-12-25T09:30:00Z");
  const found = [row(1, new Date("2026-12-24T08:00:00Z"), arrived), row(2, "Fri, 25 Dez 2026 10:00:00 CEST", arrived), row(3, "nonsense", "nonsense"), row(4, undefined)];
  const client = Object.assign(new ImapFlow({ host: "imap.example.test", port: 993, secure: true, logger: false }), {
    getMailboxLock: async () => ({ release() {} }), mailbox: { exists: found.length, uidValidity: 7n }, fetch: async function* () { yield* found; } });
  const rows = await searchMessages(client, { folder: "INBOX" });
  assert.deepEqual(rows.map(({ uid, date, receivedAt }) => [uid, date, receivedAt]),
    [[4, "", 0], [3, "", 0], [2, "2026-12-25 09:30", arrived.getTime()], [1, "2026-12-24 08:00", arrived.getTime()]]);
});
