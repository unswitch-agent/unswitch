import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { DirectAuthorization, DirectEffect } from "../server/broker/direct-effect.ts";
import { mailAuthorization } from "../server/connectors/direct/mail-authorization.ts";
import { upsertDirectSecretAsync, type DirectAccountSecret } from "../server/connectors/direct/store.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const app = "imap-mail";
const method = "direct.mailOp";
const mismatch = /does not match the reviewed operation/;
const message = { folder: "INBOX", uid: 7, uid_validity: "42" };
const recipient = { name: "Review Team", address: "team@example.test" };
type Args = Record<string, unknown>;

async function mailboxes(t: TestContext) {
  resetUser(LOCAL_USER);
  const broker = startTestBroker();
  t.after(() => broker.close());
  const add = (email: string) => upsertDirectSecretAsync(LOCAL_USER, {
    app, email, password: "fixture", imapHost: "imap.example.test", smtpHost: "smtp.example.test",
  });
  return [await add("primary@example.test"), await add("secondary@example.test")] as const;
}

function plan(name: string, args: Args, target?: string, lookup = false) {
  return mailAuthorization(app, "imap_mail_" + name, args, target, lookup);
}

function request(account: DirectAccountSecret, op: string, args: Args) {
  return { app, accountId: account.id, connectedAt: account.connectedAt, op, args };
}

function checkOnce(authorize: DirectAuthorization, input: ReturnType<typeof request>, effect: DirectEffect) {
  assert.throws(() => authorize("direct.caldavOp", input), mismatch);
  assert.throws(() => authorize(method, { ...input, app: "icloud-mail" }), mismatch);
  assert.throws(() => authorize(method, { ...input, connectedAt: input.connectedAt + 1 }), mismatch);
  assert.throws(() => authorize(method, { ...input, op: input.op === "send" ? "read" : "send" }), mismatch);
  assert.throws(() => authorize(method, { ...input, args: { ...input.args, extra: true } }), mismatch);
  assert.equal(authorize(method, input), effect);
  assert.throws(() => authorize(method, input), mismatch);
}

test("direct mail reads allow each selected mailbox once and bind the exact search, folder and UID", async t => {
  const [first, second] = await mailboxes(t);
  const query = { query: "agenda", unread_only: true };
  const search = plan("search", query);
  assert.throws(() => search(method, request(first, "search", { query: "salary" })), mismatch);
  for (const mailbox of [first, second]) checkOnce(search, request(mailbox, "search", query), "read");

  const folders = plan("list_folders", { account: first.id });
  assert.throws(() => folders(method, request(second, "listFolders", {})), mismatch);
  checkOnce(folders, request(first, "listFolders", {}), "read");
  const read = plan("read", { account: first.id, ...message });
  for (const replacement of [{ folder: "Sent" }, { uid: 8 }, { uid_validity: "43" }]) {
    assert.throws(() => read(method, request(first, "read", { ...message, ...replacement })), mismatch);
  }
  checkOnce(read, request(first, "read", message), "read");
});

test("only a search or a read may use the copy on this computer, once for each mailbox", async t => {
  const [first, second] = await mailboxes(t), kept = true, query = { query: "agenda" };
  const search = plan("search", query);
  for (const mailbox of [first, second]) {
    const input = { ...request(mailbox, "search", query), kept };
    assert.throws(() => search(method, { ...input, kept: "yes" }), mismatch);
    assert.throws(() => search(method, { ...input, args: { query: "salary" } }), mismatch);
    assert.equal(search(method, input), "read");
    assert.throws(() => search(method, input), mismatch);
    // The rest of the same search may still be online.
    assert.equal(search(method, request(mailbox, "search", query)), "read");
  }
  const read = plan("read", { account: first.id, ...message });
  assert.throws(() => read(method, { ...request(first, "read", { ...message, uid: 8 }), kept }), mismatch);
  assert.equal(read(method, { ...request(first, "read", message), kept }), "read");
  const folders = plan("list_folders", { account: first.id });
  assert.throws(() => folders(method, { ...request(first, "listFolders", {}), kept }), mismatch);
  const send = { to: "to@example.test", subject: "Meeting", body: "See you there." };
  const sending = plan("send", { account: first.id, ...send }, JSON.stringify([first.id, first.connectedAt, []]));
  assert.throws(() => sending(method, { ...request(first, "send", send), kept }), mismatch);
});

test("attachment reads consume only selected message parts, including when two share a UID", async t => {
  const [first] = await mailboxes(t);
  const files = ["2", "3"].map(part => ({ uid: message.uid, uid_validity: message.uid_validity, part }));
  const target = JSON.stringify([first.id, first.connectedAt, files.map(f => ({ ...f, folder: "INBOX", name: f.part + ".txt" }))]);
  const read = plan("read_attachments", { account: first.id, files }, target);
  assert.throws(() => read(method, request(first, "attachment", { ...message, part: "4" })), mismatch);
  for (const file of files) checkOnce(read, request(first, "attachment", { ...message, part: file.part }), "read");
  const selected = { ...message, part: "2" };
  const download = plan("download_attachment", { account: first.id, ...selected });
  assert.throws(() => download(method, request(first, "attachment", { ...selected, part: "3" })), mismatch);
  checkOnce(download, request(first, "attachment", selected), "read");
});

test("SMTP approval binds normalized headers, blind recipients, content and reviewed attachment bytes", async t => {
  const [first, second] = await mailboxes(t);
  const file = { file_id: "art_1234567890abcdef", name: "agenda.txt", mimetype: "text/plain", bytes: 2,
    sha256: createHash("sha256").update("hi").digest("hex") };
  const target = JSON.stringify([first.id, first.connectedAt, [file]]);
  const args = { account: first.id, to: "Review Team <team@example.test>", cc: "copy@example.test", bcc: "blind@example.test",
    in_reply_to: "<thread@example.test>", subject: " Agenda ", body: "Notes", file_id: file.file_id };
  const attachment = { filename: file.name, contentType: file.mimetype, contentBase64: "aGk=", sha256: file.sha256 };
  const expected = { to: [recipient], cc: [{ name: "", address: args.cc }], bcc: [{ name: "", address: args.bcc }],
    subject: "Agenda", body: args.body, in_reply_to: args.in_reply_to, attachments: [attachment] };
  const bound = mailAuthorization(app,"imap_mail_send",args,target,false,"eff_fixture");
  assert.throws(() => bound(method,request(first,"send",expected)),mismatch);
  assert.throws(() => bound(method,request(first,"send",{...expected,deliveryEffectId:"eff_other"})),mismatch);
  checkOnce(bound,request(first,"send",{...expected,deliveryEffectId:"eff_fixture"}),"send");
  const send = plan("send", args, target);
  assert.throws(() => send(method, request(second, "send", expected)), mismatch);
  for (const replacement of [
    { to: expected.cc }, { cc: [] }, { bcc: [] }, { bcc: [...expected.bcc, recipient] }, { subject: "Changed" },
    { in_reply_to: "<other@example.test>" }, { body: "Changed" }, { attachments: [] },
    ...[{ filename: "other.txt" }, { contentType: "text/html" }, { contentBase64: "aG8=" }, { sha256: "0".repeat(64) }]
      .map(change => ({ attachments: [{ ...attachment, ...change }] })),
  ]) assert.throws(() => send(method, request(first, "send", { ...expected, ...replacement })), mismatch);
  checkOnce(send, request(first, "send", expected), "send");
});

test("a draft binds its reviewed files, folder and blind recipients", async t => {
  const [first] = await mailboxes(t);
  const file = { file_id: "art_1234567890abcdef", name: "agenda.txt", mimetype: "text/plain", bytes: 2, sha256: createHash("sha256").update("hi").digest("hex") };
  const args = { account: first.id, to: "Review Team <team@example.test>", bcc: "blind@example.test", in_reply_to: "<thread@example.test>", subject: "Agenda", body: "Notes", file_id: file.file_id };
  const identity = JSON.stringify([first.id, first.connectedAt, first.email, "INBOX", undefined, undefined]), placement = { folder: "Drafts", kind: "share" };
  const attachment = { filename: file.name, contentType: file.mimetype, contentBase64: "aGk=", sha256: file.sha256 };
  const expected = { to: [recipient], cc: [], bcc: [{ name: "", address: args.bcc }], subject: "Agenda", body: "Notes", in_reply_to: args.in_reply_to, attachments: [attachment], reviewedPlacement: placement };
  const draft = plan("draft", args, JSON.stringify({ identity, placement, files: [file] }));
  for (const replacement of [{ bcc: [] }, { attachments: [] }, { attachments: undefined }, { attachments: [{ ...attachment, contentBase64: "aG8=" }] }, { attachments: [{ ...attachment, filename: "other.txt" }] }, { reviewedPlacement: { ...placement, folder: "Shared" } }])
    assert.throws(() => draft(method, request(first, "draft", { ...expected, ...replacement })), mismatch);
  checkOnce(draft, request(first, "draft", expected), "write");
  const unseen = plan("draft", args, JSON.stringify({ identity, placement }));
  assert.throws(() => unseen(method, request(first, "draft", expected)), mismatch, "the review never showed a file");
});

test("destination lookup cannot change mail, and the eventual change is bound to its reviewed placement", async t => {
  const [first] = await mailboxes(t);
  const draft = { to: "Review Team <team@example.test>", subject: "Agenda", body: "Draft" };
  const cases: [string, string, Args, string, string, DirectEffect][] = [
    ["draft", "draft", draft, "draft", "Drafts", "write"],
    ["update_message", "update", { ...message, action: "archive" }, "archive", "Archive", "write"],
    ["update_message", "update", { ...message, action: "move", destination_folder: "Project" }, "move", "Project", "write"],
    ["update_message", "update", { ...message, action: "move", destination_folder: "Junk" }, "move", "Junk", "delete"],
    ["delete_message", "delete", message, "trash", "Trash", "delete"],
  ];
  for (const [name, op, values, action, folder, effect] of cases) {
    const args = { ...values, account: first.id };
    const identity = JSON.stringify([first.id, first.connectedAt, first.email, "INBOX", values.uid_validity, values.uid]);
    const placement = { folder, kind: effect === "delete" ? "delete" : "share", ...(folder === "Junk" ? { disposition: "junk" } : {}) };
    const input = { ...(op === "draft" ? { ...draft, to: [recipient], cc: [], bcc: [] } : args), reviewedPlacement: placement };
    const lookup = plan(name, args, undefined, true);
    assert.throws(() => lookup(method, request(first, op, input)), mismatch);
    checkOnce(lookup, request(first, "placement", { action, destination_folder: values.destination_folder }), "read");
    const change = plan(name, args, JSON.stringify({ identity, placement }));
    assert.throws(() => change(method, request(first, "placement", { action })), mismatch);
    assert.throws(() => change(method, request(first, op, { ...input, reviewedPlacement: { ...placement, folder: "Other" } })), mismatch);
    checkOnce(change, request(first, op, input), effect);
  }
  const identity = JSON.stringify([first.id, first.connectedAt, first.email, message.folder, message.uid_validity, message.uid]);
  for (const [name, op, action, effect] of [
    ["update_message", "update", { action: "star" }, "write"],
    ["delete_message", "delete", { permanently_delete: true }, "delete"],
  ] as const) {
    const args = { ...message, ...action, account: first.id };
    const lookup = plan(name, args, undefined, true);
    assert.throws(() => lookup(method, request(first, "placement", { action: "trash" })), mismatch);
    checkOnce(plan(name, args, identity), request(first, op, args), effect);
  }
});
