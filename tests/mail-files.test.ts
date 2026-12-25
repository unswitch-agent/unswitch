// Files and formatting in mail written on the Inbox page. The click covers the exact bytes: these checks swap a file, a name or
// the text and make sure nothing else can travel on the same click.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { hostedFilePlan, PageChanges } from "../server/broker/page-changes.ts";
import { FileTransfers } from "../server/broker/file-transfers.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../server/connectors/direct/store.ts";
import { keepOutgoing, outgoing } from "../server/pages/outgoing-files.ts";
import { pageRoutes } from "../server/routes/pages.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { isWrittenHtml, type OutgoingMail, readOutgoingMail } from "../shared/page-changes.ts";
import type { PageAccount } from "../shared/pages.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const file = (words: string, name = "plan.txt") => ({ name, type: "text/plain", bytes: Buffer.byteLength(words), sha256: createHash("sha256").update(words).digest("hex") });
const blank = { cc: "", bcc: "", subject: "Plan", text: "Here it is." };

async function mailbox(t: TestContext) {
  resetUser(LOCAL_USER);
  const cards: string[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => { cards.push(p.category); return "deny"; } });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes).route("/api", pageRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const post = async (path: string, body: object, method = "POST") => (await browser.request("/api/pages/inbox/" + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status;
  // A browser also says how long the file is, and only then does the gate look at its type.
  const upload = async (words: string) => (await browser.request("/api/pages/inbox/files", { method: "POST",
    headers: { "content-type": "application/octet-stream", "content-length": String(Buffer.byteLength(words)) }, body: words })).json();
  const account = await broker.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount",
    { app: "imap-mail", imapHost: "in.example.test", smtpHost: "out.example.test", email: "reader@example.test", password: "fixture-password" });
  assert.ok(await syncDirectAccountsFromBroker());
  syncDirectConnections(LOCAL_USER, "imap-mail");
  const sent: Record<string, unknown>[] = [];
  t.mock.method(DirectAccounts.prototype, "directMailOp", async ({ op, args }: { op: string; args: Record<string, unknown> }) => {
    if (op !== "send") return [];
    sent.push(args);
    return { visible: { accepted: ["ana@example.test"], rejected: [], unconfirmed: [] }, blind: { accepted: 0, rejected: 0, unconfirmed: 0 } };
  });
  const who: PageAccount = { app: "imap-mail", accountId: account.id, connectedAt: account.connectedAt };
  assert.equal(await post("accounts", { accounts: [who], show: true }, "PUT"), 200);
  return { post, upload, who, sent, cards };
}

it("sends formatted mail with the chosen files on one click", { timeout: 20_000 }, async t => {
  const f = await mailbox(t), words = "Meet at eight.";
  assert.deepEqual(await f.upload(words), { sha256: file(words).sha256 });
  const mail = { ...blank, account: f.who, to: "ana@example.test", html: "<div>Here <strong>it</strong> is.</div>", files: [file(words)] };
  assert.equal(await f.post("send", mail), 200);
  assert.deepEqual(f.sent, [{ to: "ana@example.test", subject: "Plan", body: "Here it is.", html: mail.html,
    attachments: [{ filename: "plan.txt", contentType: "text/plain", contentBase64: Buffer.from(words).toString("base64"), sha256: file(words).sha256 }] }]);
  assert.deepEqual(f.cards, [], "the click was the permission");
  assert.equal(await f.post("send", mail), 410, "a sent file is forgotten, so the window sends it again");
});

it("does not let a stored password leave in a file, and says so", { timeout: 20_000 }, async t => {
  const f = await mailbox(t), words = "key: sk-proj-" + createHash("sha256").update("synthetic mail file test").digest("hex");
  await f.upload(words);
  assert.equal(await f.post("send", { ...blank, account: f.who, to: "ana@example.test", files: [file(words)] }), 422);
  assert.deepEqual(f.sent, []);
});

it("ties a click to the bytes, the name and the formatting", () => {
  const account = { app: "imap-mail", accountId: "one", connectedAt: 1 }, mail = { ...blank, account, to: "ana@example.test", html: "<div>Here it is.</div>", files: [file("one")] };
  const plan = (args: object = {}) => ({ ...account, op: "send", args: { to: mail.to, subject: mail.subject, body: mail.text, html: mail.html,
    attachments: [{ filename: "plan.txt", contentType: "text/plain", bytes: 3, sha256: file("one").sha256 }], ...args } });
  const click = () => { const changes = new PageChanges(); changes.authorize("POST", "/api/pages/inbox/send", mail, () => true)?.(); return changes; };
  assert.ok(click().direct("send", plan()));
  const [attachment] = plan().args.attachments;
  for (const [args, why] of [[{ html: "<div>Here it was.</div>" }, "other formatting"], [{ html: undefined }, "none"], [{ attachments: undefined }, "no file"], [{ attachments: [{ ...attachment, sha256: file("two").sha256 }] }, "other bytes"],
    [{ attachments: [{ ...attachment, filename: "salary.txt" }] }, "another name"], [{ attachments: [attachment, attachment] }, "one more"]] as const)
    assert.equal(click().direct("send", plan(args)), undefined, why);
});

it("lets a hosted account take the same files, and only those", () => {
  const mail = (app: "gmail" | "outlook"): OutgoingMail => ({ ...blank, account: { app, accountId: "ca_mail_primary" }, to: "ana@example.test, ben@example.test", html: "<div>Hi</div>", files: [file("one")] });
  for (const [app, people, own] of [["gmail", { recipient_email: "ana@example.test", extra_recipients: ["ben@example.test"] }, { include_signature: false }],
    ["outlook", { to: "ana@example.test", cc_emails: ["ben@example.test"] }, { save_to_sent_items: true }]] as const) {
    const plan = hostedFilePlan(mail(app));
    assert.deepEqual(plan, { app, accountId: "ca_mail_primary", fields: { user_id: "me", ...people, subject: "Plan", body: "<div>Hi</div>", is_html: true, ...own },
      files: [{ name: "plan.txt", mimetype: "text/plain", bytes: 3, sha256: file("one").sha256 }] });
    const click = () => { const changes = new PageChanges(); changes.authorize("POST", "/api/pages/inbox/send", mail(app), () => true)?.(); return changes; };
    const asked = { ...plan, connectedAt: 5, selector: "account" };
    assert.ok(click().files(asked));
    assert.equal(click().hosted([]), undefined, "without the file it is another message");
    assert.equal(click().files({ ...asked, accountId: "ca_mail_other" }), undefined);
    assert.equal(click().files({ ...asked, fields: { ...plan.fields, bcc: ["eve@example.test"] } }), undefined);
    assert.equal(click().files({ ...asked, files: [{ ...plan.files[0], sha256: file("two").sha256 }] }), undefined);
    assert.equal(click().files({ ...asked, chatId: "chat" }), undefined, "a chat can't use it");
  }
});

it("hands Composio one message with the staged file", async () => {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const transfers = new FileTransfers(async (name, args) => {
    calls.push({ name, args });
    const nonce = /USW_([a-f0-9]{32})/.exec(String(args.code_to_execute))?.[1];
    return { text: "", structured: { successful: true, data: { stdout: nonce ? `USW_${nonce}=files/plan.txt=END` : "" } } };
  });
  const plan = { ...hostedFilePlan({ ...blank, account: { app: "outlook", accountId: "ca_mail_primary" }, to: "ana@example.test", files: [file("one")] }), connectedAt: 5, selector: "account" };
  const { signal } = new AbortController();
  const id = transfers.begin(plan, "session", [[file("one").sha256]]);
  await transfers.advance({ id, action: "write", index: 0, offset: 0, encoded: Buffer.from("one").toString("base64") }, signal);
  await transfers.advance({ id, action: "seal", index: 0 }, signal);
  await transfers.advance({ id, action: "deliver" }, signal);
  assert.deepEqual(calls.at(-1), { name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { session_id: "session", sync_response_to_workbench: false, tools: [{ tool_slug: "OUTLOOK_SEND_EMAIL", account: "ca_mail_primary",
    arguments: { user_id: "me", to: "ana@example.test", subject: "Plan", body: "Here it is.", is_html: false, save_to_sent_items: true, attachment: { name: "plan.txt", mimetype: "text/plain", s3key: "files/plan.txt" } } }] } });
  await transfers.close(id);
  const big = { ...plan, files: [{ ...plan.files[0], bytes: 3_000_001 }] };
  assert.throws(() => transfers.begin(big, "session", [Array.from({ length: 12 }, () => file("one").sha256)]), "Outlook takes 3 MB");
  assert.throws(() => transfers.begin({ ...plan, fields: { ...plan.fields, from_address: "boss@example.test" } }, "session", [[file("one").sha256]]));
});

it("reads only what the mail window writes", () => {
  const mail = { ...blank, account: { app: "imap-mail", accountId: "one", connectedAt: 1 }, to: "ana@example.test" };
  assert.ok(isWrittenHtml('<div>5 &lt; 6 <a href="https://example.test/?a=1&amp;b=2">here</a><br></div><blockquote type="cite"><ul><li><em>one</em></li></ul></blockquote>'));
  for (const html of ['<img src="https://example.test/x.png">', "<script>1</script>", '<div style="display:none">x</div>', '<a href="javascript:1">x</a>', "<!-- x -->", "<style>a{}</style>", '<a href="https://example.test" onclick="1">x</a>', "<DIV>x</DIV>", "a < b"])
    assert.equal(readOutgoingMail({ ...mail, html }), undefined, html);
  const ok = file("one");
  assert.deepEqual(readOutgoingMail({ ...mail, files: [ok] })?.files, [ok]);
  for (const files of [[], [{ ...ok, name: "../x" }], [{ ...ok, name: "a\nb" }], [{ ...ok, bytes: 0 }], [{ ...ok, bytes: 21 * 1024 * 1024 }], [{ ...ok, type: "x" }], [{ ...ok, sha256: "x" }], [{ ...ok, path: "/etc" }], Array.from({ length: 11 }, () => ok)])
    assert.equal(readOutgoingMail({ ...mail, files }), undefined, JSON.stringify(files).slice(0, 80));
});

it("keeps a waiting file for a few minutes and no longer", () => {
  const now = Date.now(), words = Buffer.from("wait"), [one] = [file("wait")];
  keepOutgoing(words, now);
  assert.deepEqual(outgoing([one], now + 60_000), [words]);
  assert.throws(() => outgoing([one], now + 6 * 60_000), { status: 410 });
  keepOutgoing(words, now);
  assert.throws(() => outgoing([{ ...one, bytes: 5 }], now), { status: 410 });
});
