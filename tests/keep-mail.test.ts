// How mail comes to this computer and what uses it there: the download behind the Inbox page, the setting for how much of it
// is kept, the search without a connection, and the assistant, which looks here before it goes online.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { buildDirectMailTools } from "../server/connectors/direct/mail.ts";
import { RunSession } from "../server/engine/session.ts";
import { hostedIds, hostedStretch } from "../server/pages/hosted-mail.ts";
import { keepUp, mailKept } from "../server/pages/keep-mail.ts";
import { forgetMail } from "../server/pages/mail-store.ts";
import { DATA_DIR, LOCAL_USER, user } from "../server/store/db.ts";
import { keptMail } from "../server/store/kept-mail.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import type { Chat } from "../shared/types.ts";
import type { MailFound, MailKept, MailUnread, PageAccount } from "../shared/pages.ts";
import { at, body, inboxFixture, row, until } from "./helpers/inbox-page.ts";

interface Mail { uid: number; says: string; from?: string; marks?: number; minute?: number }
type Fixture = Awaited<ReturnType<typeof inboxFixture>>;
const many = (count: number, says = (uid: number) => `Words of n${uid}x`): Mail[] => Array.from({ length: count }, (_, index) => ({ uid: index + 1, says: says(index + 1) }));
const secondsOf = ({ uid, minute = uid }: Mail) => (at + minute * 60_000) / 1_000;

/** A mailbox that can change, behind the vault's one way to a mail server. */
function serve(f: Fixture, boxes: Record<string, Mail[]>, roles: Record<string, string> = {}) {
  f.answers(op => {
    const args = f.asked.at(-1)!.args as { folder?: string; folders?: { folder: string }[]; uids?: number[]; uid?: number; limit?: number }, box = boxes[args.folder ?? "INBOX"] ?? [];
    const rowOf = (mail: Mail) => row(mail.uid, { receivedAt: secondsOf(mail) * 1_000, unread: !!((mail.marks ?? 0) & 1), subject: "Dinner " + mail.uid, ...(mail.from ? { from: mail.from } : {}) });
    if (op === "listFolders") return Object.keys(boxes).map(path => ({ path, ...(roles[path] ? { specialUse: roles[path] } : {}) }));
    if (op === "search") return box.toSorted((a, b) => b.uid - a.uid).slice(0, args.limit).map(rowOf);
    if (op === "read") return body({ text: box.find(mail => mail.uid === args.uid)?.says });
    if (op === "overview") return args.folders!.map(({ folder }) => ({ folder, uidValidity: "7", token: "", messages: boxes[folder]!.slice(-args.limit!).map(mail => [mail.uid, secondsOf(mail), mail.marks ?? 0]) }));
    if (op === "download") return {
      found: box.filter(mail => args.uids!.includes(mail.uid)).map(mail => body({ uid: mail.uid, at: secondsOf(mail), unread: !!((mail.marks ?? 0) & 1), starred: false, from: mail.from ?? "Ana Sousa <ana@example.test>", subject: "Dinner " + mail.uid,
        messageId: `<msg_fixture_000${mail.uid}@example.test>`, text: mail.says, date: new Date(secondsOf(mail) * 1_000).toISOString() })),
      gone: args.uids!.filter(uid => !box.some(mail => mail.uid === uid)),
    };
    throw new Error("Unexpected: " + op);
  });
}
async function sealed(t: TestContext) {
  const f = await inboxFixture(t);
  setSealingKey(randomBytes(32));
  t.after(() => { forgetMail(LOCAL_USER); setSealingKey(null); });
  const kept = async () => (await (await f.send("pages/inbox/kept")).json() as { kept: MailKept[] }).kept;
  const settled = async (count: number) => { let now: MailKept[] = []; for (let turn = 0; turn < 200; turn++) { now = await kept(); if (now[0]?.done && now[0].count === count) return now[0]; await new Promise(resolve => setTimeout(resolve, 10)); } assert.fail(JSON.stringify(now)); };
  const look = (seen?: string) => f.send("pages/inbox/refresh", "POST", { force: true, ...(seen ? { seen } : {}) });
  const search = async (query: string, more: object = { kept: true }) => (await (await f.send("pages/inbox/search", "POST", { query, ...more })).json() as { found: MailFound[] }).found.flatMap(({ messages }) => messages);
  const downloads = () => f.asked.filter(({ op }) => op === "download").map(({ args }) => { const { folder, uids } = args as { folder: string; uids: number[] }; return [folder, uids.length, uids[0]]; });
  return { ...f, kept, settled, look, search, downloads };
}
const files = () => { const folder = join(DATA_DIR, "memory-index"); return existsSync(folder) ? readdirSync(folder).filter(name => name.startsWith("mail-")) : []; };

it("brings the newest mail of every folder here, so it opens and is found without a connection", { timeout: 20_000 }, async t => {
  const f = await sealed(t), inbox = many(130), work: Mail[] = [{ uid: 5, says: "The Lisbon invoice", minute: 500 }], junk: Mail[] = [{ uid: 6, says: "The Lisbon lottery" }];
  serve(f, { INBOX: inbox, Work: work, Junk: junk }, { Junk: "\\Junk" });
  const { page } = await f.show([f.first]), now = await f.settled(131);
  assert.deepEqual([now.amount, now.bytes > 0, now.full], [2_000, true, undefined]);
  assert.ok(f.downloads().length <= 5, `131 messages took ${f.downloads().length} requests`);
  assert.deepEqual([f.downloads()[0], new Set(f.downloads().map(([folder]) => folder))], [["INBOX", 25, 130], new Set(["INBOX", "Work"])], "the top of the inbox first, and no junk");
  const looks = f.asked.length;
  f.answers(() => { throw new Error("connect ETIMEDOUT"); });
  assert.equal((await f.open(page.sources[0]!.messages[3]!.id)).message.text, "Words of n127x");
  const [found, ...more] = await f.search("lisb invoice");
  assert.deepEqual([found?.subject, found?.preview, more], ["Dinner 5", "The Lisbon invoice", []]);
  assert.equal((await f.open(found!.id)).message.text, "The Lisbon invoice", "what a search found here opens here");
  assert.equal(f.asked.length, looks, "nothing went to the mail server");
  assert.deepEqual((await f.search("lisbon", { kept: true, account: f.first, folder: "INBOX" })), [], "one folder is searched alone");
});

it("follows the mailbox: new mail comes, deleted mail goes, and marks change", { timeout: 20_000 }, async t => {
  const f = await sealed(t), boxes = { INBOX: many(60) };
  serve(f, boxes);
  await f.show([f.first]);
  await f.settled(60);
  boxes.INBOX = [...boxes.INBOX.filter(({ uid }) => uid !== 7), { uid: 61, says: "Just arrived", marks: 1 }];
  await f.look("elsewhere");
  await until(() => f.downloads().some(([, count, first]) => count === 1 && first === 61));
  await f.settled(60);
  assert.deepEqual([(await f.search("arrived")).map(({ subject, unread }) => [subject, unread]), (await f.search("n7x")).map(({ subject }) => subject)], [[["Dinner 61", true]], []]);
  // What the person deletes here is gone at once, before the server is asked again.
  const [arrived] = await f.search("arrived"), looks = f.downloads().length;
  f.answers(() => ({ note: "ok" }));
  assert.equal((await f.send("pages/inbox/changes", "POST", { account: f.first, do: "trash", refs: [arrived!.ref] })).status, 200);
  assert.deepEqual(await f.search("arrived"), []);
  assert.equal(f.downloads().length, looks);
});

it("finds every unread message that is kept here, also the ones the list is too short for", { timeout: 20_000 }, async t => {
  const f = await sealed(t), inbox = many(300).map(mail => ({ ...mail, marks: mail.uid % 2 })), work: Mail[] = [{ uid: 900, says: "Filed", marks: 1, minute: 900 }];
  const boxes = { INBOX: inbox, Work: work };
  serve(f, boxes);
  const { page } = await f.show([f.first]);
  assert.deepEqual(page.sources[0]!.messages.filter(({ unread }) => unread).length, 25, "the list has the newest fifty");
  await f.settled(301);
  const unread = async (limit: number, more: object = {}) => (await (await f.send("pages/inbox/unread", "POST", { limit, ...more })).json() as { found: MailUnread[] }).found[0]!;
  const looks = f.asked.length;
  assert.deepEqual([(await unread(0)).messages, (await unread(0)).more], [[], 125], "their number alone");
  const some = await unread(100), all = await unread(5_000);
  assert.deepEqual([some.messages.length, some.more, some.messages[0]?.subject], [100, 25, "Dinner 249"]);
  assert.deepEqual([all.messages.length, all.more, all.messages.every(message => message.unread)], [125, 0, true]);
  assert.equal((await f.open(all.messages.at(-1)!.id)).message.text, "Words of n1x", "the oldest opens too");
  assert.deepEqual((await unread(100, { account: f.first, folder: "Work" })).messages.map(({ subject }) => subject), ["Dinner 900"], "another folder has its own");
  assert.deepEqual((await unread(100, { query: "n101x" })).messages.map(({ subject }) => subject), ["Dinner 101"]);
  assert.deepEqual((await unread(100, { query: "n102x" })).messages, [], "one that was read is not unread");
  assert.equal(f.asked.length, looks, "nothing went to the mail server");
  f.answers(() => ({ note: "ok" }));
  assert.equal((await f.send("pages/inbox/changes", "POST", { account: f.first, do: "read", refs: [all.messages.at(-1)!.ref] })).status, 200);
  assert.equal((await unread(0)).more, 124, "marking one as read counts at once");
});

it("counts a message once where one folder holds everything", { timeout: 20_000 }, async t => {
  const f = await sealed(t), inbox = many(3), all: Mail[] = [{ uid: 50, says: "Filed away", minute: 0 }, ...inbox.map(mail => ({ ...mail, uid: mail.uid + 100, minute: mail.uid }))];
  serve(f, { INBOX: inbox, "[Gmail]/All Mail": all, Label: [{ uid: 9, says: "Filed away" }] }, { "[Gmail]/All Mail": "\\All" });
  await f.show([f.first]);
  await f.settled(4);
  assert.deepEqual((await f.search("dinner")).map(({ ref }) => (JSON.parse(ref) as string[])[0]), ["INBOX", "INBOX", "INBOX", "[Gmail]/All Mail"]);
});

it("keeps as much as the person chooses, and nothing of an account they turn off", { timeout: 20_000 }, async t => {
  const f = await sealed(t), choose = (amount: unknown, account: PageAccount = f.first) => f.send("pages/inbox/kept", "PUT", { account, amount });
  serve(f, { INBOX: many(700) });
  await f.show([f.first]);
  await f.settled(700);
  assert.equal((await choose(50)).status, 200);
  assert.equal((await f.kept())[0]?.count, 50, "less takes effect before the answer");
  assert.deepEqual([(await f.search("n651x")).length, await f.search("n650x")], [1, []]);
  await f.settled(50);
  await choose(500);
  await f.settled(500);
  assert.deepEqual([await f.search("n200x"), (await f.search("n201x")).length], [[], 1]);
  assert.deepEqual(user(LOCAL_USER).pages?.mailKept, [{ ...f.first, amount: 500 }]);
  for (const bad of [3, "50", undefined]) assert.equal((await choose(bad)).status, 400);
  assert.equal((await choose(50, f.second)).status, 404, "only for an account on the page");
  assert.ok(files().length > 2);
  await f.show([f.first], false);
  assert.deepEqual([files(), await f.kept(), user(LOCAL_USER).pages?.mailKept ?? []], [[], [], []]);
});

it("stops while no window is open, and keeps nothing where it can't be encrypted", { timeout: 20_000 }, async t => {
  const f = await sealed(t);
  setSealingKey(null);
  serve(f, { INBOX: many(5) });
  await f.show([f.first]);
  await keepUp(LOCAL_USER);
  assert.deepEqual([f.downloads(), await f.kept(), files()], [[], [], []]);
});

it("reads no more of Gmail and Outlook than the person asked for, ten messages to a request", { timeout: 20_000 }, async t => {
  const f = await sealed(t), account: PageAccount = { app: "gmail", accountId: "ca_gmail_primary" }, sent: Record<string, unknown>[] = [];
  f.broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  t.after(() => f.broker.vault.writeBlob("composio:oauth", undefined));
  const start = at / 1_000, mail: { id: string; seconds: number; labels?: string[] }[] = Array.from({ length: 64 }, (_, index) => ({ id: `msg_fixture_${index}`, seconds: start - index * 60, ...(index === 60 ? { labels: ["INBOX", "UNREAD"] } : index === 61 ? { labels: ["UNREAD"] } : {}) }));
  const composio = f.broker.broker["composio"];
  let silent = false;
  t.mock.method(composio, "composioListTools", async () => [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object", properties: { tools: { type: "array", items: { type: "object", properties: { tool_slug: { type: "string" }, arguments: { type: "object" }, account: { type: "string" } } } } } } }]);
  t.mock.method(composio, "composioCallTool", async (_name: string, { tools }: { tools: { tool_slug: string; arguments: Record<string, unknown> }[] }) => {
    const results = tools.map(({ tool_slug, arguments: args }, index) => {
      sent.push({ tool_slug, ...args });
      if (args.ids_only) return { index, tool_slug, response: { successful: true, data: { messages: silent ? [] : mail.filter(({ labels = ["INBOX"] }) => { const asked = String(args.query); return !asked.includes("is:unread") || labels.includes("UNREAD") && labels.includes("INBOX") === !asked.includes("-in:inbox"); }).map(({ id }) => ({ messageId: id })) } } };
      const query = String(args.query ?? ""), after = Number(/after:(\d+)/.exec(query)?.[1] ?? 0), before = Number(/before:(\d+)/.exec(query)?.[1] ?? Infinity);
      const messages = mail.filter(item => item.seconds > after && item.seconds < before).slice(0, Number(args.max_results)).map(({ id, seconds, labels = ["INBOX"] }) => ({ messageId: id, sender: "Ana <ana@example.test>", subject: "Hello " + id, messageTimestamp: new Date(seconds * 1_000).toISOString(), labelIds: labels,
        payload: { mimeType: "text/plain", headers: [], body: { data: Buffer.from("Inside " + id).toString("base64url") } } }));
      return { index, tool_slug, response: { successful: true, data: { messages } } };
    });
    return { text: "", structured: { successful: true, error: null, data: { results, success_count: results.length, error_count: 0 } } };
  });
  const state = user(LOCAL_USER);
  f.broker.broker["transactions"].grants.pageSettings("inbox", { show: true, accounts: [account] }, () => true)?.();
  state.connections = state.connections.map(conn => conn.app === "gmail" ? { ...conn, uninstalled: false, state: "ready", connector: "composio", accounts: [{ id: "gmail_1", composioId: account.accountId, label: "reader@example.test", status: "active" }] } : conn);
  state.pages = { inbox: [account] };
  await f.look();
  assert.equal(sent.length, 1, JSON.stringify([sent, state.pages]));
  await keepUp(LOCAL_USER);
  assert.deepEqual([sent.length, (await mailKept(LOCAL_USER)).kept.map(({ amount, count, done }) => [amount, count, done])], [1, [[50, 50, true]]], "the list alone, unless they choose more");
  sent.length = 0;
  assert.equal((await f.send("pages/inbox/kept", "PUT", { account, amount: 500 })).status, 200);
  await f.settled(64);
  assert.ok(sent.length <= 8, `64 messages took ${sent.length} requests`);
  assert.ok(sent.every(args => args.max_results === 10 && args.verbose === true && args.include_payload === true && args.include_spam_trash === false), JSON.stringify(sent[0]));
  assert.deepEqual((await f.search("inside msg_fixture_63")).map(({ subject }) => subject), ["Hello msg_fixture_63"]);
  const unread = async (query = "") => { const { found: [found] } = await (await f.send("pages/inbox/unread", "POST", { limit: 100, query })).json() as { found: MailUnread[] }; return found!.messages.map(({ ref }) => ref); };
  assert.deepEqual([await unread(), await unread("inside")], [["msg_fixture_60"], ["msg_fixture_60", "msg_fixture_61"]], "the inbox leaves out what was filed, and a search finds it");
  // One new message is one request, and what is here already isn't read again.
  sent.length = 0;
  mail.unshift({ id: "msg_fixture_new", seconds: start + 60 });
  await f.look();
  await f.settled(65);
  assert.deepEqual(sent.map(({ query }) => /after/.test(String(query))), [false, true]);

  // Mail that was deleted elsewhere is looked for once a day, with one request for up to 500 messages.
  const store = keptMail(state, account), yesterday = async () => { const { reach } = await store.size(); assert.ok(reach); await store.checked(Date.now(), { ...reach, comparedAt: Date.now() - 25 * 3_600_000 }); };
  const compared = () => sent.filter(({ ids_only, query }) => ids_only && !String(query).includes("is:unread")).length, count = async () => (await store.size()).count;
  /** A round that is under way already, as after a look, makes the next call do nothing. */
  const rounds = async (done: () => Promise<boolean>) => { for (let turn = 0; turn < 200 && !await done(); turn++) { await keepUp(LOCAL_USER); await new Promise(resolve => setTimeout(resolve, 5)); } };
  mail.splice(20, 2);
  await f.look();
  let turns = 0;
  await rounds(async () => ++turns > 10);
  assert.deepEqual([compared(), await count()], [0, 65]);
  silent = true;
  await yesterday();
  await rounds(async () => compared() > 0);
  assert.deepEqual([compared(), await count()], [1, 65], "an empty answer isn't believed while the page lists mail");
  silent = false;
  Object.assign(mail.find(({ id }) => id === "msg_fixture_60")!, { labels: ["INBOX"] });
  Object.assign(mail.find(({ id }) => id === "msg_fixture_61")!, { labels: ["INBOX", "UNREAD"] });
  Object.assign(mail.find(({ id }) => id === "msg_fixture_62")!, { labels: ["UNREAD"] });
  turns = 0;
  await rounds(async () => ++turns > 10);
  assert.equal(compared(), 1, "and it isn't asked again right away");
  await yesterday();
  await rounds(async () => await count() < 65);
  assert.deepEqual([compared(), await count()], [2, 63]);
  await rounds(async () => (await unread()).includes("msg_fixture_61"));
  assert.deepEqual([await unread(), await unread("inside")], [["msg_fixture_61"], ["msg_fixture_61", "msg_fixture_62"]], "what was read, or moved, elsewhere is noted too");
  assert.deepEqual(await f.search("inside msg_fixture_19"), [], "what is gone is not found either");
  turns = 0;
  await rounds(async () => ++turns > 10);
  assert.equal(compared(), 2, "that is it for today");
});

it("asks Outlook which messages are still there, and how they are marked", async () => {
  const rows = [{ id: "msg_fixture_0001", isRead: false, isDraft: false, parentFolderId: "inbox", flag: { flagStatus: "notFlagged" } }, { id: "msg_fixture_0002", isRead: true, isDraft: false, parentFolderId: "inbox", flag: { flagStatus: "flagged" } }, { id: "msg_fixture_0003", isRead: true, isDraft: false, parentFolderId: "junk" }];
  const steps = [];
  for await (const step of hostedIds("outlook", async () => [{ value: rows }], ["junk"])) steps.push(step);
  assert.deepEqual(steps, [{ ids: ["msg_fixture_0001", "msg_fixture_0002"], unread: ["msg_fixture_0001"], starred: ["msg_fixture_0002"], ended: true }]);
});

it("asks Outlook for a stretch of time, without drafts, junk and deleted mail", async () => {
  const calls: Record<string, unknown>[] = [];
  const message = (id: string, minute: number, over: object = {}) => ({ id, subject: id, from: { emailAddress: { name: "Ana", address: "ana@example.test" } }, receivedDateTime: `2026-12-24T08:0${minute}:00Z`, isRead: true, parentFolderId: "inbox", body: { contentType: "html", content: `<p>${id}</p>` }, ...over });
  const found = await hostedStretch("outlook", async list => { calls.push(...list.map(({ args }) => args)); return [{ value: [message("msg_fixture_0003", 3), message("msg_fixture_0002", 2, { parentFolderId: "junk" }), message("msg_fixture_0001", 1, { isDraft: true })] }]; }, { from: 1_798_099_200, to: 1_798_099_500, limit: 10, without: ["junk"] });
  assert.deepEqual([found.mail.map(({ row: { ref }, text }) => [ref, text?.html]), found.ended], [[["msg_fixture_0003", "<p>msg_fixture_0003</p>"]], true]);
  assert.deepEqual([found.oldest, found.newest], [1, 3].map(minute => Date.parse(`2026-12-24T08:0${minute}:00Z`) / 1_000), "what is left out still says how far this went");
  const [{ filter, folder, top, orderby } = {}] = calls;
  assert.deepEqual([filter, folder, top, orderby], ["receivedDateTime ge 2026-12-24T08:00:00Z and receivedDateTime le 2026-12-24T08:05:00Z", "allfolders", 10, ["receivedDateTime desc"]]);
});

function assistant(t: TestContext, f: Fixture, chatId = "chat_fixture") {
  const conn = user(LOCAL_USER).connections.find(({ app }) => app === "imap-mail")!;
  Object.assign(conn, { access: "ask", readPolicy: "allow", disclosurePolicy: "trust" });
  const chat: Chat = { id: chatId, title: "Mail", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: false, privateSources: [], running: false, waiting: null, preview: "" };
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, buildDirectMailTools("imap-mail"));
  t.after(() => session.stop());
  let turn = 0;
  return (tool: "search" | "read", args: object) => session.callTool(`${chatId}-${++turn}`, "imap_mail_" + tool, { account: f.first.accountId, ...args }, AbortSignal.timeout(5_000));
}

it("lets the assistant search and read here first, and go online for what is not here", { timeout: 20_000 }, async t => {
  const f = await sealed(t), boxes = { INBOX: many(700, uid => uid === 650 ? "The Lisbon invoice" : `Words of n${uid}x`) };
  serve(f, boxes);
  await f.show([f.first]);
  await f.settled(700);
  f.allow();
  const ask = assistant(t, f), online = async (work: () => Promise<{ text: string; isError: boolean }>) => { const before = f.asked.length, answer = await work(); assert.equal(answer.isError, false, answer.text); return { text: answer.text, asked: f.asked.slice(before).map(({ op }) => op) }; };
  const found = await online(() => ask("search", { query: "lisbon invoice" }));
  assert.match(found.text, /encrypted copy on this computer, checked less than a minute ago/);
  assert.match(found.text, /UID 650 \(UID validity 7\).*Subject: Dinner 650/);
  assert.deepEqual(found.asked, []);
  const read = await online(() => ask("read", { uid: 650, uid_validity: "7" }));
  assert.match(read.text, /From: Ana Sousa[\s\S]*Subject: Dinner 650[\s\S]*The Lisbon invoice/);
  assert.deepEqual(read.asked, []);
  assert.deepEqual((await online(() => ask("read", { uids: [650, 649], uid_validity: "7" }))).asked, []);
  // The server may know more: another folder, a word nothing here has, and mail that is older than what is kept.
  assert.deepEqual((await online(() => ask("search", { folder: "Archive" }))).asked, ["search"]);
  assert.deepEqual((await online(() => ask("search", { query: "unheard" }))).asked, ["search"]);
  await f.send("pages/inbox/kept", "PUT", { account: f.first, amount: 50 });
  await f.settled(50);
  assert.deepEqual((await online(() => ask("search", { from: "ana" }))).asked, [], "twenty of the newest fifty are enough");
  assert.deepEqual((await online(() => ask("search", { query: "n690x" }))).asked, ["search"], "one of them is not");
  assert.deepEqual((await online(() => ask("read", { uid: 3, uid_validity: "7" }))).asked, ["read"]);
});

it("gives the assistant nothing from here that it may not read, and asks the person once", { timeout: 20_000 }, async t => {
  const f = await sealed(t);
  serve(f, { INBOX: many(5, uid => "Secret plan " + uid) });
  await f.show([f.first]);
  await f.settled(5);
  const looks = f.asked.length, refused = await assistant(t, f, "chat_no")("search", { query: "secret" });
  assert.deepEqual([refused.isError, f.cards.length, f.asked.length - looks], [true, 1, 0]);
  assert.doesNotMatch(refused.text, /Dinner|Secret plan/);
  f.allow();
  const answer = await assistant(t, f, "chat_yes")("search", { query: "secret" });
  assert.deepEqual([answer.isError, f.cards.length, f.asked.length - looks], [false, 2, 0], answer.text);
  // An account that isn't on the Inbox page has nothing here, whatever the chat may read.
  assert.equal(keptMail(user(LOCAL_USER), f.second).folders.size, 0);
});

it("falls back to what is here when the mail server can't be reached, and says how old it is", { timeout: 20_000 }, async t => {
  const f = await sealed(t);
  serve(f, { INBOX: many(5) });
  await f.show([f.first]);
  await f.settled(5);
  f.allow();
  const ask = assistant(t, f), kept = keptMail(user(LOCAL_USER), f.first);
  kept.folders.set("INBOX", { checkedAt: Date.now() - 3 * 60 * 60_000 });
  f.answers(() => { throw new Error("getaddrinfo ENOTFOUND in.example.test"); });
  const old = await ask("search", { query: "words" });
  assert.equal(old.isError, false, old.text);
  assert.match(old.text, /gave no answer[\s\S]*last checked at 20\d\d-[\s\S]*Dinner 5/);
  assert.equal((await ask("search", { query: "unheard" })).isError, true, "nothing found here doesn't mean that there is nothing");
  f.answers(() => { throw new Error("Mail authentication failed."); });
  assert.equal((await ask("search", { query: "words" })).isError, true, "a sign-in that ended is not a missing connection");
});
