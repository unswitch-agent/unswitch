// The Inbox page reads mail by itself: no model, no chat and no schedule. These checks follow one signed click to the
// vault and back, and make sure neither the permission nor the mail goes any further than the page.
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { getBrokerClient, withChatDispatch, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { PERSON_REQUIRED } from "../server/broker/protocol.ts";
import { removeDirectAccountAsync } from "../server/connectors/direct/index.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../server/connectors/direct/store.ts";
import type { HostedRead } from "../server/pages/hosted.ts";
import { hostedMail, hostedMessage } from "../server/pages/hosted-mail.ts";
import { refreshInbox } from "../server/pages/inbox.ts";
import { noticeChange } from "../server/pages/noticed-changes.ts";
import { forgetDisconnected, shownPages } from "../server/pages/shown-accounts.ts";
import { pageRoutes } from "../server/routes/pages.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { buildTileTools } from "../server/tiles/tools.ts";
import { type FolderPage, type InboxPage, type InboxSource, type MailFound, type OpenMessage, type PageAccount, pageMessages, type PageMessage, sameMailboxTwice } from "../shared/pages.ts";
import type { DispatchPermissions } from "../shared/dispatch-permissions.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const at = Date.parse("2026-12-24T08:00:00Z");
const row = (uid: number, over: object = {}) => ({ uid, uidValidity: "7", receivedAt: at + uid * 60_000, date: "", from: `Ana Sousa <ana@example.test>`, subject: "Dinner " + uid, unread: uid === 2, flagged: false, messageId: `<msg_fixture_000${uid}@example.test>`, ...over });
const body = (over: object = {}) => ({ from: "", to: "reader@example.test", cc: "", subject: "", date: "", messageId: "", text: "Shall we meet at eight?", html: "", attachments: [], uidValidity: "7", ...over });

async function fixture(t: TestContext) {
  resetUser(LOCAL_USER);
  const cards: string[] = [];
  let verdict: "deny" | "once" = "deny";
  const broker = startTestBroker({ reviewPermissionForTest: async p => { cards.push(p.category); return verdict; } });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  broker.client.onAnswer(noticeChange);
  broker.broker["transactions"].grants.revoke();
  const enroll = (email: string) => broker.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount",
    { app: "imap-mail", imapHost: "in.example.test", smtpHost: "out.example.test", email, password: "fixture-password" });
  const first = await enroll("reader@example.test"), second = await enroll("other@example.test");
  assert.ok(await syncDirectAccountsFromBroker());
  syncDirectConnections(LOCAL_USER, "imap-mail");
  const asked: { op: unknown; account: unknown; args: unknown }[] = [], ahead: { account: unknown; args: unknown }[] = [];
  let answer: (op: string, account: string) => unknown = op => op === "read" ? body() : [row(2), row(1)];
  t.mock.method(DirectAccounts.prototype, "directMailOp", async (params: Record<string, unknown>) => {
    if (params.op === "readBatch") {
      ahead.push({ account: params.accountId, args: params.args });
      const { uids } = params.args as { uids: number[] };
      return uids.map(uid => uid === 1 ? { uid, ok: false, error: "Message unavailable." } : { uid, ok: true, message: body({ text: "Read ahead " + uid }) });
    }
    asked.push({ op: params.op, account: params.accountId, args: params.args });
    return answer(String(params.op), String(params.accountId));
  });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes).route("/api", pageRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const send = (path: string, method = "GET", data?: object) => browser.request("/api/" + path, { method, ...(data ? { headers: { "content-type": "application/json" }, body: JSON.stringify(data) } : {}) });
  const known = ({ id, connectedAt }: { id: string; connectedAt: number }): PageAccount => ({ app: "imap-mail", accountId: id, connectedAt });
  const show = async (accounts: PageAccount[], on = true, page = "inbox") => {
    const response = await send(`pages/${page}/accounts`, "PUT", { accounts, show: on });
    return { status: response.status, page: await response.json() as InboxPage };
  };
  const open = async (id: string) => { const response = await send("pages/inbox/messages/" + id); return { status: response.status, message: await response.json() as OpenMessage }; };
  const saved = async () => (await broker.client.call<DispatchPermissions>("permissions.list")).saved;
  return { broker, cards, asked, ahead, first: known(first), second: known(second), send, show, open, saved, allow: () => { verdict = "once"; }, answers: (next: typeof answer) => { answer = next; } };
}

it("blames the account only when its sign-in is refused, not for one message, folder or search", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.allow();
  // The fixture never has the text of this one ahead of time.
  const id = (await f.show([f.first])).page.sources[0]!.messages[1]!.id;
  const failures = async () => {
    const looks = [`messages/${id}`, `messages/${id}/files/2`].map(path => f.send("pages/inbox/" + path));
    const [message, file] = await Promise.all(looks);
    const folder = await f.send("pages/inbox/folder", "POST", { account: f.first, folder: "Archive" });
    const search = await f.send("pages/inbox/search", "POST", { query: "dinner" });
    const { found } = await search.json() as { found: MailFound[] };
    return { answers: [message!.status, file!.status, folder.status, found[0]?.problem], account: shownPages(user(LOCAL_USER)).inbox.sources[0] };
  };
  f.answers(() => { throw new Error("Message unavailable."); });
  const one = await failures();
  assert.deepEqual(one.answers, [409, 409, 409, true], "whoever asked is told");
  assert.deepEqual([one.account?.problem, one.account?.messages.length], [undefined, 2]);
  f.answers(() => { throw new Error("Mail authentication failed."); });
  const refused = await failures();
  assert.deepEqual([refused.answers, refused.account?.problem], [[409, 409, 409, true], "account"]);
});

it("shows a mailbox after one signed click, without a model, a chat or a schedule", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const model = t.mock.method(f.broker.broker["piModels"], "completeSimple", async () => ({}));
  const { status, page } = await f.show([f.first]);
  assert.equal(status, 200);
  const [source] = page.sources;
  assert.deepEqual(source?.messages.map(({ id: _id, ...message }) => message), [
    { ref: '["INBOX",2,"7"]', from: "Ana Sousa", address: "ana@example.test", subject: "Dinner 2", at: "2026-12-24T08:02:00.000Z", unread: true },
    { ref: '["INBOX",1,"7"]', from: "Ana Sousa", address: "ana@example.test", subject: "Dinner 1", at: "2026-12-24T08:01:00.000Z" },
  ]);
  assert.deepEqual(f.asked, [{ op: "search", account: f.first.accountId, args: { folder: "INBOX", limit: 50, previews_except: [] } }], "one list, and not the other mailbox");
  assert.deepEqual((await f.saved()).map(({ reach, category, purpose }) => [reach, category, purpose]), [["pages", "Mail", "Read"]]);
  assert.deepEqual([f.cards, user(LOCAL_USER).schedules, user(LOCAL_USER).chats.length, model.mock.callCount()], [[], [], 0, 0]);
  assert.doesNotMatch(JSON.stringify(page), /msg_fixture/i, "the window gets where a message is and nothing else about the mailbox");
});

it("opens a message once, and hides nothing in it from the person", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const { page } = await f.show([f.first]);
  const id = page.sources[0]?.messages[1]?.id ?? "";
  const token = "https://shop.example.com/confirm?token=" + "a1B2".repeat(12);
  f.answers(() => body({ html: `<p>Shall we meet at eight?</p><p hidden>unseen</p><img src="https://track.example.com/x.gif"><script>steal()</script><a href="${token}">Confirm your seat</a>`, attachments: [{ part: "2", filename: "menu.pdf", contentType: "application/pdf", size: 9 }] }));
  const { status, message } = await f.open(id);
  assert.equal(status, 200);
  assert.match(message.text, /Shall we meet at eight\?/);
  assert.doesNotMatch(message.text, /unseen/);
  assert.doesNotMatch(message.html ?? "", /track\.example|steal|src=/, "nothing in a message can run or load");
  assert.deepEqual(message.pictures, ["https://track.example.com/x.gif"], "a picture on the web waits until the person asks");
  assert.deepEqual(message.links, [{ label: "Confirm your seat", href: token }]);
  assert.deepEqual([message.to, message.own, message.files], ["reader@example.test", "reader@example.test", [{ part: "2", name: "menu.pdf", type: "application/pdf", size: 9 }]]);
  assert.deepEqual(f.asked.at(-1), { op: "read", account: f.first.accountId, args: { folder: "INBOX", uid: 1, uid_validity: "7" } });
  const looks = f.asked.length;
  assert.equal((await f.open(id)).message.text, message.text);
  assert.equal(f.asked.length, looks, "the second time it is there already");
  assert.equal((await f.open("0".repeat(24))).status, 404);
  // Hidden again, its messages can't be opened either.
  const before = f.asked.length;
  await f.show([f.first], false);
  assert.equal((await f.open(id)).status, 404);
  assert.equal(f.asked.length, before);
});

it("never lets the page write, send, look elsewhere or reach a model", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first]);
  const as = (task: string, op: string, account = f.first, args: object = {}) => withScheduledDispatch(task + "." + "a".repeat(64), true,
    () => withProviderDispatch(() => {}, undefined, () => getBrokerClient().call("direct.mailOp", { ...account, op, args }), () => op === "send" ? "send" : op === "update" ? "write" : "read", true));
  await as("page-inbox", "search");
  const before = f.asked.length;
  await assert.rejects(as("page-inbox", "send", f.first, { to: "to@example.test", subject: "Hi", body: "Hi" }));
  await assert.rejects(as("page-inbox", "update", f.first, { uid: 1, uid_validity: "7", action: "mark_read" }));
  await assert.rejects(as("page-inbox", "search", f.second), "an account that was not shown");
  await assert.rejects(as("page-calendar", "search"), "another page");
  await assert.rejects(as("sch_1", "search"), "a scheduled task");
  await f.broker.vault.writeSecret("openai", "sk-fixture");
  t.mock.method(f.broker.broker["transactions"].grants.models, "complete", () => "trusted");
  t.mock.method(f.broker.broker["piModels"], "getModel", () => ({ id: "one", provider: "openai" }));
  const model = t.mock.method(f.broker.broker["piModels"], "completeSimple", async () => ({ role: "assistant", content: [], stopReason: "stop" }));
  await assert.rejects(withScheduledDispatch("page-inbox." + "a".repeat(64), false,
    () => f.broker.client.call("llm.completeSimple", { providerId: "openai", modelId: "one", context: { messages: [] }, options: {} })), new RegExp(PERSON_REQUIRED));
  assert.equal(model.mock.callCount(), 0);
  assert.equal(f.asked.length, before, "nothing refused reached the mail server");
  assert.deepEqual(f.cards, [], "a page fails quietly instead of asking");
  // Mail on the calendar, or a calendar in the inbox, is not something to confirm.
  assert.equal((await f.show([f.first], true, "calendar")).status, 400);
});

it("saves which accounts to show in the profile, and never the mail itself", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first]);
  assert.equal(shownPages(user(LOCAL_USER)).inbox.sources[0]?.messages.length, 2);
  assert.deepEqual(user(LOCAL_USER).pages?.inbox, [f.first]);
  // Backups and exports are copies of this. Mail has files of its own that stay out of them, see mail-store.test.ts.
  assert.doesNotMatch(JSON.stringify(user(LOCAL_USER)), /Dinner|Ana Sousa|ana@example/);
  // The assistant is told about the page, not what is in it.
  const tool = buildTileTools().find(item => item.name === "tile_read");
  assert.ok(tool);
  const told = JSON.stringify(await tool.run({ id: "tile_inbox" }, { userId: LOCAL_USER } as Parameters<typeof tool.run>[1], new AbortController().signal));
  assert.match(told, /newest mail from 1 connected account/);
  assert.doesNotMatch(told, /Dinner|Ana Sousa/);
});

it("forgets the mail with its permission or its account, and says why something is missing", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first, f.second]);
  f.answers((_op, account) => { if (account === f.first.accountId) throw new Error("Mail authentication failed."); return [row(3)]; });
  const sources = (await refreshInbox(LOCAL_USER, { force: true })).sources;
  assert.deepEqual(sources.map(({ problem, messages }) => [problem, messages.length]), [["account", 2], [undefined, 1]], "one that fails keeps what it had and leaves the other alone");
  const [row0] = (await f.saved()).filter(item => item.reach === "pages");
  assert.ok(row0);
  const response = await f.send("permissions/dispatch", "POST", { action: "revoke", permission: row0 });
  assert.equal(response.status, 200);
  const left = shownPages(user(LOCAL_USER)).inbox.sources;
  assert.equal(left.length, 1, "withdrawing it in Settings takes the mail along");
  const gone = left[0]!;
  await removeDirectAccountAsync(LOCAL_USER, "imap-mail", gone.accountId);
  forgetDisconnected(LOCAL_USER);
  assert.deepEqual(shownPages(user(LOCAL_USER)).inbox.sources, []);
});

it("asks again after a minute, longer after each failure, or when told to", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first]);
  const looks = () => f.asked.length;
  assert.equal(looks(), 1);
  await refreshInbox(LOCAL_USER);
  assert.equal(looks(), 1);
  const later = (minutes: number) => refreshInbox(LOCAL_USER, { seen: "elsewhere" }, Date.now() + minutes * 60_000);
  await later(1);
  assert.equal(looks(), 2);
  f.answers(() => { throw new Error("connect ETIMEDOUT"); });
  assert.equal((await refreshInbox(LOCAL_USER, { force: true })).sources[0]?.problem, "unreachable");
  await refreshInbox(LOCAL_USER);
  assert.equal(looks(), 3);
  for (const minute of [1, 2, 3, 4, 5, 6, 7]) await later(minute);
  assert.equal(looks(), 6, "after one minute, two more and four more");
  f.answers(() => []);
  assert.deepEqual((await later(15)).sources.map(({ problem, messages }) => [problem, messages]), [[undefined, []]]);
});

const until = async (ready: () => boolean) => { for (let turn = 0; turn < 200 && !ready(); turn++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(ready()); };

it("reads the newest messages ahead when the page opens, and leaves them alone on Start", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.answers(() => Array.from({ length: 30 }, (_, index) => row(30 - index)));
  const { page } = await f.show([f.first]);
  await until(() => f.ahead.length === 2);
  assert.deepEqual(f.ahead.map(item => (item.args as { uids: number[] }).uids), [[30, 29, 28, 27, 26, 25, 24, 23, 22, 21], [20, 19, 18, 17, 16, 15, 14, 13, 12, 11]]);
  const looks = f.asked.length;
  assert.match((await f.open(page.sources[0]!.messages[3]!.id)).message.text, /Read ahead 27/);
  assert.equal(f.asked.length, looks, "no request for a message that was read ahead");
  await f.send("pages/inbox/refresh", "POST", { force: true });
  await until(() => f.asked.length === looks + 1);
  assert.equal(f.ahead.length, 2, "what is known is not read again");
  f.answers(() => [row(31), row(30)]);
  await f.send("pages/inbox/refresh", "POST", { force: true, seen: "start" });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.ahead.length, 2);
  // The text of the first one never comes. It is asked for once, and then waits for someone to open it.
  f.answers(() => [row(1)]);
  for (let turn = 0; turn < 3; turn++) await f.send("pages/inbox/refresh", "POST", { force: true });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.ahead.length, 3);
});

/** As the assistant does it, once the person said yes. */
const assistant = (f: Awaited<ReturnType<typeof fixture>>, account: PageAccount, op: string, args: object, task?: string) => {
  f.allow();
  const work = () => withProviderDispatch(() => {}, undefined, () => getBrokerClient().call("direct.mailOp", { ...account, op, args }), () => op === "send" ? "send" : "write");
  return task ? withScheduledDispatch(task + "." + "a".repeat(64), false, work) : withChatDispatch("chat_fixture", work);
};
const subjects = () => shownPages(user(LOCAL_USER)).inbox.sources.map(({ messages }) => messages.map(message => message.subject));

it("looks again in a moment when mail was changed here or by the assistant, and only at what is shown", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const { page } = await f.show([f.first]);
  const searches = () => f.asked.filter(item => item.op === "search").map(item => item.account);
  const later = row(3);
  f.answers(op => op === "search" ? [later, row(2)] : { note: "ok" });
  await assistant(f, f.first, "update", { folder: "INBOX", uid: 1, uid_validity: "7", action: "mark_read" });
  await assistant(f, f.second, "send", { to: "to@example.test", subject: "Hi", body: "Hi" }, "sch_1");
  await assistant(f, f.first, "send", { to: "to@example.test", subject: "Hi", body: "Hi" }, "sch_1");
  assert.deepEqual(searches(), [f.first.accountId], "not yet");
  await until(() => subjects()[0]?.[0] === "Dinner 3");
  assert.deepEqual(searches(), [f.first.accountId, f.first.accountId]);
  // Reading alone is no change, whoever does it.
  await f.open(page.sources[0]!.messages[0]!.id);
  assert.equal((await f.send("pages/inbox/changes", "POST", { account: f.first, do: "unread", refs: [page.sources[0]!.messages[0]!.ref] })).status, 200);
  await until(() => searches().length === 3);
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(searches().length, 3);
});

it("does not bring back what was just archived, in the inbox or in a folder", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const { page } = await f.show([f.first]);
  const folder = async (more: object) => { const response = await f.send("pages/inbox/folder", "POST", { account: f.first, folder: "Work", ...more }); return await response.json() as FolderPage; };
  f.answers(() => [row(2), row(1)]);
  const work = await folder({});
  const held: (() => void)[] = [];
  const old = (op: string) => op === "search" ? new Promise(resolve => { held.push(() => resolve([row(2), row(1)])); }) : op === "placement" ? { folder: "Archive", kind: "share" } : { note: "ok" };
  f.answers(old);
  const look = refreshInbox(LOCAL_USER, {}, Date.now() + 60_000), open = folder({});
  await until(() => held.length === 2);
  for (const ref of [page.sources[0]!.messages[0]!.ref, work.messages[1]!.ref]) assert.equal((await f.send("pages/inbox/changes", "POST", { account: f.first, do: "archive", refs: [ref] })).status, 200);
  for (const answer of held.splice(0)) answer();
  await look;
  assert.deepEqual([subjects(), (await open).messages.map(item => item.subject)], [[["Dinner 1"]], ["Dinner 2"]]);
  // The folder changed, so the next time anyone asks it is read again. After that it waits for its turn.
  f.answers(() => [row(2), row(5)]);
  assert.deepEqual((await folder({ due: true })).messages.map(item => item.subject), ["Dinner 2", "Dinner 5"]);
  const asked = f.asked.length;
  assert.equal((await folder({ due: true })).messages.length, 2);
  assert.equal(f.asked.length, asked);
  await assistant(f, f.first, "send", { to: "to@example.test", subject: "Hi", body: "Hi" });
  f.answers(() => { throw new Error("connect ETIMEDOUT"); });
  assert.equal((await folder({ due: true })).messages.length, 2, "nobody asked for this look, so its failure shows nowhere");
  assert.equal(shownPages(user(LOCAL_USER)).inbox.sources[0]?.problem, undefined);
});

it("opens a known folder at once and looks again behind it", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first]);
  const folder = async (kept: boolean) => await (await f.send("pages/inbox/folder", "POST", { account: f.first, folder: "Work", kept })).json() as FolderPage;
  const first = await folder(true);
  assert.deepEqual([first.messages.length, f.asked.length, (first.checkedAt ?? 0) > 0], [2, 2, true]);
  f.answers(() => [row(9)]);
  assert.deepEqual(await folder(true), first);
  assert.equal(f.asked.length, 2, "the kept list needs no request");
  assert.deepEqual((await folder(false)).messages.map(item => item.subject), ["Dinner 9"]);
  assert.equal((await f.send("pages/inbox/folder", "POST", { account: f.second, folder: "Work", kept: true })).status, 404, "an account that was not shown");
});

it("searches every account, or the folder that is open", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first, f.second]);
  f.asked.length = 0;
  let searched = 0;
  f.answers((op, account) => {
    if (account === f.second.accountId) throw new Error("connect ETIMEDOUT");
    if (op === "listFolders") return [{ path: "INBOX" }, { path: "Archive", specialUse: "\\Archive" }, { path: "Old/Sent", specialUse: "\\Sent" }, { path: "Work" }];
    return op === "read" ? body() : [row(++searched)];
  });
  const search = async (data: object) => { const response = await f.send("pages/inbox/search", "POST", data); return { status: response.status, found: (await response.json() as { found?: MailFound[] }).found ?? [] }; };
  const { found } = await search({ query: "  anna\n invoice " });
  assert.deepEqual(found.map(({ accountId, messages, problem }) => [accountId === f.first.accountId, messages.map(item => item.subject), problem]), [[true, ["Dinner 3", "Dinner 2", "Dinner 1"], undefined], [false, [], true]]);
  const searches = () => f.asked.filter(item => item.op === "search" && item.account === f.first.accountId).map(item => item.args);
  const known = ["7.2", "7.1"];
  assert.deepEqual(searches(), ["INBOX", "Archive", "Old/Sent"].map(folder => ({ folder, limit: 50, words: ["anna", "invoice"], previews_except: folder === "INBOX" ? known : [] })));
  assert.equal((await f.open(found[0]!.messages[0]!.id)).status, 200, "a result opens like any other message");
  f.asked.length = 0;
  await search({ query: "anna", account: f.first, folder: "Work" });
  assert.deepEqual(searches(), [{ folder: "Work", limit: 50, words: ["anna"], previews_except: [] }]);
  assert.equal((await search({ query: " " })).status, 400);
  assert.equal((await search({ query: "anna", account: f.first })).status, 404);
});

it("still opens what an earlier search found, whichever answer came last", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.allow();
  await f.show([f.first]);
  const held = new Map<string, () => void>(), uids: Record<string, number> = { slow: 11, quick: 12 };
  f.answers(op => {
    if (op === "listFolders") return [{ path: "INBOX" }];
    if (op === "read") return body();
    const { words: [word = ""] = [] } = f.asked.at(-1)!.args as { words?: string[] }, found = [row(uids[word] ?? Number(word))];
    return word === "slow" ? new Promise(resolve => { held.set(word, () => resolve(found)); }) : found;
  });
  const search = async (query: string) => (await (await f.send("pages/inbox/search", "POST", { query })).json() as { found: MailFound[] }).found[0]!.messages[0]!.id;
  const slow = search("slow");
  while (!held.has("slow")) await new Promise(resolve => setImmediate(resolve));
  const quick = await search("quick");
  held.get("slow")!();
  for (const id of [quick, await slow]) assert.equal((await f.open(id)).status, 200);
  // Another window goes on looking. What it finds takes the place of the oldest search in the end.
  for (const uid of [21, 22, 23]) await search(String(uid));
  assert.deepEqual([(await f.open(quick)).status, (await f.open(await slow)).status], [404, 200]);
  await f.show([f.first], false);
  assert.equal((await f.open(await slow)).status, 404, "nothing opens once the account is hidden");
});

it("finds the email a task links to: the one it has read, or else wherever the accounts keep it", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first, f.second]);
  const linked = async (messageId: unknown) => { const response = await f.send("pages/inbox/linked", "POST", { messageId }); return { status: response.status, found: (await response.json() as { found?: MailFound[] }).found ?? [] }; };
  const id = "<msg_fixture_0002@example.test>";
  f.asked.length = 0;
  f.answers((op, account) => {
    if (op === "listFolders") return [{ path: "INBOX" }, { path: "Archive", specialUse: "\\Archive" }];
    if (op === "read") return body({ messageId: id });
    return account === f.first.accountId && JSON.stringify(f.asked.at(-1)?.args).includes("Archive") ? [row(2)] : [];
  });
  const { found } = await linked(id);
  assert.deepEqual(found.map(({ messages }) => messages.map(item => item.subject)), [["Dinner 2"], []]);
  const looks = f.asked.filter(item => item.op === "search" && item.account === f.first.accountId).map(item => item.args);
  assert.deepEqual(looks, ["INBOX", "Archive"].map(folder => ({ folder, limit: 50, message_id: id, previews_except: folder === "INBOX" ? ["7.2", "7.1"] : [] })));
  assert.equal((await f.open(found[0]!.messages[0]!.id)).message.messageId, id);
  f.asked.length = 0;
  assert.deepEqual((await linked(id)).found.map(({ accountId, messages }) => [accountId, messages.length]), [[f.first.accountId, 1]]);
  assert.deepEqual(f.asked, [], "its text was read, so no account is asked again");
  for (const bad of [undefined, "", "a@example.test", "<a b@example.test>", "<a@example.test>\r\nX", 5]) assert.equal((await linked(bad)).status, 400);
  assert.deepEqual(f.asked, []);
});

it("shows how a message starts, its star and its files, and asks for the words of each one only once", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.answers(() => [
    row(2, { flagged: true, files: 2, preview: "<!--[if !mso]><!-->[https://news.example.com/a?token=" + "a1B2".repeat(9) + "]\n\u034F \u200C\n==========\nTen small   museums (https://news.example.com/b) worth<!--<![endif]--> a detour <!--[if ms" }),
    row(1, { files: 0, preview: "https://news.example.com/only" })]);
  const shown = (page: { messages: PageMessage[] } | undefined) => page?.messages.map(({ subject, starred, files, preview }) => [subject, starred, files, preview]);
  const first = [["Dinner 2", true, 2, "Ten small museums worth a detour"], ["Dinner 1", undefined, undefined, undefined]];
  assert.deepEqual(shown((await f.show([f.first])).page.sources[0]), first, "a link says little, and can sign its reader in");
  // The next look brings what is new and leaves out what is known. A star can change at any time.
  f.answers(() => [row(3, { files: 1, preview: "See you there" }), row(2), row(1, { flagged: true })]);
  await f.send("pages/inbox/refresh", "POST", { force: true });
  assert.deepEqual(f.asked.at(-1)?.args, { folder: "INBOX", limit: 50, previews_except: ["7.2", "7.1"] });
  assert.deepEqual(shown(shownPages(user(LOCAL_USER)).inbox.sources[0]), [["Dinner 3", undefined, 1, "See you there"], ["Dinner 2", undefined, 2, "Ten small museums worth a detour"], ["Dinner 1", true, undefined, undefined]]);
  // Numbers start again when a server builds its mailbox anew, so the same number is then another message.
  f.answers(() => [row(2, { uidValidity: "8", preview: "Something else" })]);
  await f.send("pages/inbox/refresh", "POST", { force: true });
  assert.deepEqual(shown(shownPages(user(LOCAL_USER)).inbox.sources[0]), [["Dinner 2", undefined, undefined, "Something else"]]);
  await f.send("pages/inbox/refresh", "POST", { force: true });
  assert.deepEqual(f.asked.at(-1)?.args, { folder: "INBOX", limit: 50, previews_except: ["8.2"] });
});

it("does not let a sender pass for someone else, and names what is missing", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.answers(() => [row(1, { from: `"billing@bank.example" <x@other.example.test>` }), row(2, { from: "(unknown sender)", subject: "(no subject)" }), row(3, { from: "Ana\u202E Sousa\n <ana@example.test>", subject: " A\u200B  long\tday " })]);
  const [source] = (await f.show([f.first])).page.sources;
  assert.deepEqual(source?.messages.map(({ from, address, subject }) => [from, address, subject]), [
    ["x@other.example.test", "x@other.example.test", "Dinner 1"], ["Unknown sender", undefined, "No subject"], ["Ana Sousa", "ana@example.test", "A long day"]]);
});

it("reads Gmail and Outlook through the connection the person already has", async () => {
  const calls: { slug: string; args: Record<string, unknown> }[] = [];
  const reader = (...answers: Record<string, unknown>[]): HostedRead => async list => { calls.push(...list); return answers; };
  assert.deepEqual(await hostedMail("gmail", reader({ messages: [
    { messageId: "msg_fixture_0001", sender: "Ana <ana@example.test>", subject: "Hello", messageTimestamp: "2026-12-24T08:00:00Z", labelIds: ["INBOX", "UNREAD", "STARRED"], attachmentList: [{ filename: "menu.pdf" }, { filename: "map.png" }], preview: { body: "See you" } },
    { messageId: "msg_fixture_0002", sender: "Rui <rui@example.test>", subject: "Bye", labelIds: ["INBOX"], attachmentList: [] }, { subject: "no id" }] }), 50), [
    { ref: "msg_fixture_0001", sender: "Ana <ana@example.test>", to: "", subject: "Hello", at: "2026-12-24T08:00:00.000Z", unread: true, starred: true, files: 2, preview: "See you" },
    { ref: "msg_fixture_0002", sender: "Rui <rui@example.test>", to: "", subject: "Bye", at: undefined, unread: false, starred: false, preview: "" }]);
  assert.deepEqual(await hostedMail("outlook", reader({ value: [
    { id: "msg_fixture_0003", from: { emailAddress: { name: "Ana", address: "ana@example.test" } }, subject: "Hello", receivedDateTime: "2026-12-24T08:00:00Z", isRead: false, bodyPreview: "See you", hasAttachments: true, flag: { flagStatus: "flagged" } },
    { id: "msg_fixture_0004", isDraft: true }, { id: "msg_fixture_0005", isRead: true, hasAttachments: false, flag: { flagStatus: "notFlagged" } }] }), 50), [
    { ref: "msg_fixture_0003", sender: "Ana <ana@example.test>", to: "", subject: "Hello", at: "2026-12-24T08:00:00.000Z", unread: true, starred: true, files: true, preview: "See you" },
    { ref: "msg_fixture_0005", sender: "", to: "", subject: "", at: undefined, unread: false, starred: false, preview: "" }]);
  const encoded = (value: string) => Buffer.from(value).toString("base64url");
  assert.deepEqual(await hostedMessage("gmail", reader({ messageText: "stub", payload: { mimeType: "multipart/mixed", headers: [{ name: "To", value: "me@example.test" }, { name: "Message-ID", value: "<msg_fixture_0001@example.test>" }, { name: "Reply-To", value: "desk@example.test" }], parts: [
    { mimeType: "text/plain", body: { data: encoded("Plain") } }, { mimeType: "text/html", body: { data: encoded("<p>Rich</p>") } }, { mimeType: "application/pdf", filename: "menu.pdf", body: { attachmentId: "a" } }] } }), "msg_fixture_0001"),
  { plain: "Plain", html: "<p>Rich</p>", files: [{ name: "menu.pdf" }], to: "me@example.test", cc: "", replyTo: "desk@example.test", messageId: "<msg_fixture_0001@example.test>" });
  assert.deepEqual(await hostedMessage("outlook", reader({ body: { contentType: "html", content: "<p>Rich</p>" }, toRecipients: [{ emailAddress: { address: "me@example.test" } }], hasAttachments: true }), "msg_fixture_0003"),
    { plain: "", html: "<p>Rich</p>", to: "<me@example.test>", cc: "", replyTo: "", messageId: "", files: [], hasFiles: true });
  assert.deepEqual(calls.map(item => item.slug), ["GMAIL_FETCH_EMAILS", "OUTLOOK_LIST_MESSAGES", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "OUTLOOK_GET_MESSAGE"]);
  assert.deepEqual(calls.map(item => item.args.user_id), ["me", "me", "me", "me"]);
  await assert.rejects(hostedMail("gmail", reader({ error: "x" }), 50), /did not answer/);
  calls.length = 0;
  for (const wish of [{ query: "anna" }, { query: "anna", folder: "Label_1" }]) for (const app of ["gmail", "outlook"] as const) await hostedMail(app, reader({ messages: [] }), 50, wish);
  assert.deepEqual(calls.map(({ slug, args: { query, search, label_ids, folder, orderby } }) => [slug, query ?? search, label_ids ?? folder, orderby]), [
    ["GMAIL_FETCH_EMAILS", "anna", undefined, undefined], ["OUTLOOK_LIST_MESSAGES", "anna", "allfolders", undefined],
    ["GMAIL_FETCH_EMAILS", "anna", ["Label_1"], undefined], ["OUTLOOK_LIST_MESSAGES", "anna", "Label_1", undefined]], "Outlook can't search and sort at once");
  calls.length = 0;
  for (const app of ["gmail", "outlook"] as const) await hostedMail(app, reader({ messages: [] }), 50, { messageId: "<o'neil@example.test>" });
  assert.deepEqual(calls.map(({ slug, args: { query, search, filter, folder, orderby } }) => [slug, query ?? filter, search, folder, orderby]), [
    ["GMAIL_FETCH_EMAILS", "rfc822msgid:o'neil@example.test", undefined, undefined, undefined], ["OUTLOOK_LIST_MESSAGES", "internetMessageId eq '<o''neil@example.test>'", undefined, "allfolders", undefined]]);
});

it("keeps an Outlook choice for the inbox away from its calendar", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  t.after(() => f.broker.vault.writeBlob("composio:oauth", undefined));
  const sent: string[] = [];
  t.mock.method(f.broker.broker["composio"], "composioCallTool", async (_name: string, args: { tools: { tool_slug: string }[] }) => { sent.push(...args.tools.map(item => item.tool_slug)); return { text: "", structured: {} }; });
  const account = "ca_outlook_primary";
  f.broker.broker["transactions"].grants.pageSettings("inbox", { show: true, accounts: [{ app: "outlook", accountId: account }] }, () => true)?.();
  const ask = (slug: string, page = "inbox") => withScheduledDispatch(`page-${page}.` + "a".repeat(64), true, () => getBrokerClient().call("composio.callTool", {
    name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { sync_response_to_workbench: false, tools: [{ tool_slug: slug, arguments: {}, account }] } }));
  await ask("OUTLOOK_LIST_MESSAGES");
  await ask("OUTLOOK_GET_MESSAGE");
  await assert.rejects(ask("OUTLOOK_LIST_EVENTS"));
  await assert.rejects(ask("OUTLOOK_LIST_MESSAGES", "calendar"));
  await assert.rejects(ask("OUTLOOK_SEND_EMAIL"));
  assert.deepEqual(sent, ["OUTLOOK_LIST_MESSAGES", "OUTLOOK_GET_MESSAGE"]);
});

it("puts every mailbox in one list, and one that is connected twice in it once", () => {
  const message = (n: number, over: Partial<PageMessage> = {}): PageMessage => ({ id: "a" + n, ref: "a" + n, from: "Ana", address: "ana@example.test", subject: "Dinner " + n, at: new Date(at + n * 60_000).toISOString(), ...over });
  const source = (accountId: string, messages: PageMessage[], over: Partial<InboxSource> = {}): InboxSource => ({ app: "imap-mail", accountId, messages, ...over });
  const four = [1, 2, 3, 4].map(n => message(n));
  const again = four.map(item => ({ ...item, id: "b" + item.id }));
  assert.ok(sameMailboxTwice([source("one", four), source("two", again)]));
  assert.equal(pageMessages([source("one", four), source("two", again)]).length, 4);
  // One newsletter that came to both of the person's addresses is two messages.
  const news = [message(9)];
  const both = pageMessages([source("one", news), source("two", [message(9, { id: "b9" }), message(1)])], ({ accountId }) => accountId);
  assert.deepEqual(both.map(({ id, tag }) => [id, tag]), [["a9", "one"], ["b9", "two"], ["a1", "two"]]);
  assert.deepEqual(pageMessages([source("one", news, { problem: "off" })]), []);
});
