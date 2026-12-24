// The Inbox page reads mail by itself: no model, no chat and no schedule. These checks follow one signed click to the
// vault and back, and make sure neither the permission nor the mail goes any further than the page.
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { getBrokerClient, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { PERSON_REQUIRED } from "../server/broker/protocol.ts";
import { removeDirectAccountAsync } from "../server/connectors/direct/index.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../server/connectors/direct/store.ts";
import type { HostedRead } from "../server/pages/hosted.ts";
import { hostedMail, hostedMessage } from "../server/pages/hosted-mail.ts";
import { refreshInbox } from "../server/pages/inbox.ts";
import { forgetDisconnected, shownPages } from "../server/pages/shown-accounts.ts";
import { pageRoutes } from "../server/routes/pages.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { buildTileTools } from "../server/tiles/tools.ts";
import { type InboxPage, type InboxSource, type OpenMessage, type PageAccount, pageMessages, type PageMessage, sameMailboxTwice } from "../shared/pages.ts";
import type { DispatchPermissions } from "../shared/dispatch-permissions.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const at = Date.parse("2026-12-24T08:00:00Z");
const row = (uid: number, over: object = {}) => ({ uid, uidValidity: "7", receivedAt: at + uid * 60_000, date: "", from: `Ana Sousa <ana@example.test>`, subject: "Dinner " + uid, unread: uid === 2, flagged: false, messageId: `<msg_fixture_000${uid}@example.test>`, ...over });
const body = (over: object = {}) => ({ from: "", to: "reader@example.test", cc: "", subject: "", date: "", messageId: "", text: "Shall we meet at eight?", html: "", attachments: [], uidValidity: "7", ...over });

async function fixture(t: TestContext) {
  resetUser(LOCAL_USER);
  const cards: string[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => { cards.push(p.category); return "deny"; } });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  broker.broker["transactions"].grants.revoke();
  const enroll = (email: string) => broker.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount",
    { app: "imap-mail", imapHost: "in.example.test", smtpHost: "out.example.test", email, password: "fixture-password" });
  const first = await enroll("reader@example.test"), second = await enroll("other@example.test");
  assert.ok(await syncDirectAccountsFromBroker());
  syncDirectConnections(LOCAL_USER, "imap-mail");
  const asked: { op: unknown; account: unknown; args: unknown }[] = [];
  let answer: (op: string, account: string) => unknown = op => op === "read" ? body() : [row(2), row(1)];
  t.mock.method(DirectAccounts.prototype, "directMailOp", async (params: Record<string, unknown>) => {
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
  return { broker, cards, asked, first: known(first), second: known(second), send, show, open, saved, answers: (next: typeof answer) => { answer = next; } };
}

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
  assert.deepEqual(f.asked, [{ op: "search", account: f.first.accountId, args: { folder: "INBOX", limit: 50 } }], "one list, no message text, and not the other mailbox");
  assert.deepEqual((await f.saved()).map(({ reach, category, purpose }) => [reach, category, purpose]), [["pages", "Mail", "Read"]]);
  assert.deepEqual([f.cards, user(LOCAL_USER).schedules, user(LOCAL_USER).chats.length, model.mock.callCount()], [[], [], 0, 0]);
  assert.doesNotMatch(JSON.stringify(page), /msg_fixture/i, "the window gets where a message is and nothing else about the mailbox");
});

it("reads a message only when it is opened, and hides nothing in it from the person", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const { page } = await f.show([f.first]);
  const id = page.sources[0]?.messages[0]?.id ?? "";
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
  assert.deepEqual(f.asked.at(-1), { op: "read", account: f.first.accountId, args: { folder: "INBOX", uid: 2, uid_validity: "7" } });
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
  await assert.rejects(as("page-inbox", "readBatch"));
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

it("saves which accounts to show and never the mail itself", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first]);
  assert.equal(shownPages(user(LOCAL_USER)).inbox.sources[0]?.messages.length, 2);
  assert.deepEqual(user(LOCAL_USER).pages?.inbox, [f.first]);
  // Everything that is written to disk is a copy of this.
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

it("asks again after five minutes, a minute after a failure, or when told to", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.first]);
  const looks = () => f.asked.length;
  assert.equal(looks(), 1);
  await refreshInbox(LOCAL_USER);
  assert.equal(looks(), 1);
  await refreshInbox(LOCAL_USER, {}, Date.now() + 6 * 60_000);
  assert.equal(looks(), 2);
  f.answers(() => { throw new Error("connect ETIMEDOUT"); });
  assert.equal((await refreshInbox(LOCAL_USER, { force: true })).sources[0]?.problem, "unreachable");
  await refreshInbox(LOCAL_USER);
  assert.equal(looks(), 3);
  f.answers(() => []);
  assert.deepEqual((await refreshInbox(LOCAL_USER, {}, Date.now() + 61_000)).sources.map(({ problem, messages }) => [problem, messages]), [[undefined, []]]);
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
    { messageId: "msg_fixture_0001", sender: "Ana <ana@example.test>", subject: "Hello", messageTimestamp: "2026-12-24T08:00:00Z", labelIds: ["INBOX", "UNREAD"], preview: { body: "See you" } },
    { messageId: "msg_fixture_0002", sender: "Rui <rui@example.test>", subject: "Bye", labelIds: ["INBOX"] }, { subject: "no id" }] }), 50), [
    { ref: "msg_fixture_0001", sender: "Ana <ana@example.test>", to: "", subject: "Hello", at: "2026-12-24T08:00:00.000Z", unread: true, preview: "See you" },
    { ref: "msg_fixture_0002", sender: "Rui <rui@example.test>", to: "", subject: "Bye", at: undefined, unread: false, preview: "" }]);
  assert.deepEqual(await hostedMail("outlook", reader({ value: [
    { id: "msg_fixture_0003", from: { emailAddress: { name: "Ana", address: "ana@example.test" } }, subject: "Hello", receivedDateTime: "2026-12-24T08:00:00Z", isRead: false, bodyPreview: "See you" },
    { id: "msg_fixture_0004", isDraft: true }] }), 50), [
    { ref: "msg_fixture_0003", sender: "Ana <ana@example.test>", to: "", subject: "Hello", at: "2026-12-24T08:00:00.000Z", unread: true, preview: "See you" }]);
  const encoded = (value: string) => Buffer.from(value).toString("base64url");
  assert.deepEqual(await hostedMessage("gmail", reader({ messageText: "stub", payload: { mimeType: "multipart/mixed", headers: [{ name: "To", value: "me@example.test" }, { name: "Message-ID", value: "<msg_fixture_0001@example.test>" }, { name: "Reply-To", value: "desk@example.test" }], parts: [
    { mimeType: "text/plain", body: { data: encoded("Plain") } }, { mimeType: "text/html", body: { data: encoded("<p>Rich</p>") } }, { mimeType: "application/pdf", filename: "menu.pdf", body: { attachmentId: "a" } }] } }), "msg_fixture_0001"),
  { plain: "Plain", html: "<p>Rich</p>", files: [{ name: "menu.pdf" }], to: "me@example.test", cc: "", replyTo: "desk@example.test", messageId: "<msg_fixture_0001@example.test>" });
  assert.deepEqual(await hostedMessage("outlook", reader({ body: { contentType: "html", content: "<p>Rich</p>" }, toRecipients: [{ emailAddress: { address: "me@example.test" } }], hasAttachments: true }), "msg_fixture_0003"),
    { plain: "", html: "<p>Rich</p>", to: "<me@example.test>", cc: "", replyTo: "", messageId: "", files: [], hasFiles: true });
  assert.deepEqual(calls.map(item => item.slug), ["GMAIL_FETCH_EMAILS", "OUTLOOK_LIST_MESSAGES", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "OUTLOOK_GET_MESSAGE"]);
  assert.deepEqual(calls.map(item => item.args.user_id), ["me", "me", "me", "me"]);
  await assert.rejects(hostedMail("gmail", reader({ error: "x" }), 50), /did not answer/);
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
  const both = pageMessages([source("one", news), source("two", [message(9, { id: "b9" }), message(1)])], [], ({ accountId }) => accountId);
  assert.deepEqual(both.map(({ id, tag }) => [id, tag]), [["a9", "one"], ["b9", "two"], ["a1", "two"]]);
  assert.deepEqual(pageMessages([source("one", news, { problem: "off" })]), []);
  // What the assistant added stays, unless it is the same message.
  assert.deepEqual(pageMessages([source("one", news)], [{ id: "x", from: "ana", subject: "dinner 9" }, { id: "y", from: "Bot", subject: "From Slack" }]).map(item => item.id), ["a9", "y"]);
});
