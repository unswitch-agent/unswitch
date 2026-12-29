// The mail that is kept on this computer: how it is stored and searched, how it is read from a mail server, and that
// nothing of it can be read without the key or stays after its message or account is gone.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { downloadMail, mailOverview } from "../server/broker/mail-download.ts";
import { keepOnly } from "../server/pages/mail-store.ts";
import { DATA_DIR, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { keptAmount, keptMail, type KeptMessage } from "../server/store/kept-mail.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import { mailRef } from "../shared/page-changes.ts";
import type { PageAccount } from "../shared/pages.ts";
import { mailServer } from "./helpers/mail-server.ts";

const folder = join(DATA_DIR, "memory-index");
const files = () => existsSync(folder) ? readdirSync(folder).filter(name => name.startsWith("mail-")) : [];
const one: PageAccount = { app: "imap-mail", accountId: "one", connectedAt: 1 };
const ref = (uid: number, place = "INBOX") => mailRef({ folder: place, uid, uidValidity: "7" });
const letter = (uid: number, says: string, over: Partial<KeptMessage["row"]> = {}, marks: Partial<KeptMessage> = {}): KeptMessage => ({
  row: { ref: ref(uid), from: "Ana Sousa <ana@example.test>", to: "me@example.test", subject: "Subject " + uid, at: uid * 60_000, messageId: `<msg_fixture_${uid}@example.test>`, ...over },
  says, text: { plain: says, html: "", to: "me@example.test", files: [] }, ...marks,
});

function profile(t: TestContext) {
  resetUser(LOCAL_USER);
  setSealingKey(randomBytes(32));
  const start = () => { resetUser(LOCAL_USER); user(LOCAL_USER).pages = { inbox: [one] }; return user(LOCAL_USER); };
  t.after(() => { keepOnly(user(LOCAL_USER), []); setSealingKey(null); resetUser(LOCAL_USER); });
  return { state: start(), restart: start };
}

it("finds words inside messages, whole or in part, also after a restart, and shows nothing of them on the disk", async t => {
  const { state, restart } = profile(t), kept = keptMail(state, one);
  await kept.add([letter(1, "The Lisbon invoice is attached."), letter(2, "Reunião às oito, com café."), letter(3, "明天开会讨论预算"), letter(4, "Lisbon again", { from: "Rui <rui@example.test>" }, { unread: true })]);
  const uids = async (wish: object, mail = kept) => (await mail.find({ limit: 50, ...wish })).map(row => JSON.parse(row.ref)[1] as number);
  assert.deepEqual(await uids({ words: "lisbon" }), [4, 1], "the newest first");
  assert.deepEqual(await uids({ words: "invoi LISB" }), [1], "every word, in any order");
  assert.deepEqual(await uids({ words: "reuniao cafe" }), [2], "with or without accents");
  assert.deepEqual(await uids({ words: "预算" }), [3]);
  assert.deepEqual([await uids({ words: "lisbon", unread: true }), await uids({ from: "rui" }), await uids({ subject: "subject 2" }), await uids({ since: 3 * 60_000 }), await uids({ words: "!!" })], [[4], [4], [2], [4, 3], []]);
  assert.deepEqual(await uids({ words: "nothing here" }), []);
  for (const name of files()) assert.doesNotMatch(readFileSync(join(folder, name)).toString("latin1"), /Lisbon|invoice|ana@|msg_fixture|INBOX/i);
  const again = keptMail(restart(), one);
  assert.deepEqual([await uids({ words: "lisbon", unread: true }, again), (await again.text(ref(1)))?.text.plain], [[4], "The Lisbon invoice is attached."]);
  // Another key, such as another computer's, opens none of it.
  setSealingKey(randomBytes(32));
  t.mock.method(console, "warn", () => {});
  assert.deepEqual(await uids({ words: "lisbon" }, keptMail(restart(), one)), []);
});

it("changes only the files a message is in, and one that is damaged costs only its own messages", async t => {
  const { state, restart } = profile(t), kept = keptMail(state, one);
  t.mock.method(console, "warn", () => {});
  for (const start of [0, 100, 200]) await kept.add(Array.from({ length: 100 }, (_, index) => letter(start + index + 1, "Words " + (start + index + 1))));
  const before = new Map(files().map(name => [name, readFileSync(join(folder, name))]));
  assert.equal(before.size, 7, "three files of rows, three of texts and one that lists them");
  await kept.drop([ref(150)]);
  const same = files().filter(name => before.get(name)?.equals(readFileSync(join(folder, name))));
  assert.equal(same.length, 4, "the first and last hundred are not written again");
  assert.deepEqual([(await kept.size()).count, await kept.find({ words: "150", limit: 5 })], [299, []]);
  await kept.mark({ starred: new Set([ref(7)]) }, [ref(7), ref(8)]);
  assert.deepEqual((await kept.find({ words: "words", limit: 300 })).filter(row => row.starred).map(row => row.ref), [ref(7)]);
  const damaged = join(folder, same.find(name => name.endsWith("-1.enc"))!);
  writeFileSync(damaged, readFileSync(damaged).fill(0, 60, 90));
  const again = keptMail(restart(), one);
  await again.find({ words: "words", limit: 300 });
  assert.deepEqual([(await again.size()).count, (await again.refs()).has(ref(7)), (await again.refs()).has(ref(250))], [199, false, true]);
  await again.keepNewest(20);
  assert.deepEqual([(await again.size()).count, (await again.refs()).has(ref(281)), (await again.refs()).has(ref(280))], [20, true, false]);
});

it("counts a message that is in two folders once, and keeps nothing without a key or an account", async t => {
  const { state } = profile(t), kept = keptMail(state, one), id = { messageId: "<msg_fixture_same@example.test>" };
  await kept.add([letter(1, "Shared words", { ref: ref(9, "Work"), ...id }), letter(1, "Shared words", id)]);
  assert.deepEqual((await kept.find({ words: "shared", limit: 5 })).map(row => row.ref), [ref(1)]);
  assert.deepEqual((await kept.find({ words: "shared", folder: "Work", limit: 5 })).map(row => row.ref), [ref(9, "Work")]);
  keepOnly(state, []);
  assert.deepEqual([files(), await kept.find({ words: "shared", limit: 5 })], [[], []]);
  setSealingKey(null);
  const plain = keptMail(state, one);
  await plain.add([letter(1, "Never on the disk")]);
  assert.deepEqual([files(), (await plain.size()).count], [[], 0]);
});

it("keeps 2,000 messages where reading is free, and the list where each request counts", t => {
  const { state } = profile(t), gmail: PageAccount = { app: "gmail", accountId: "ca_gmail_primary" };
  assert.deepEqual([keptAmount(state, one), keptAmount(state, gmail)], [2_000, 50]);
  state.pages = { ...state.pages, mailKept: [{ ...gmail, amount: 500 }, { ...one, amount: 0 }] };
  assert.deepEqual([keptAmount(state, one), keptAmount(state, gmail)], [100_000, 500]);
});

const part = (kind: string, encoding: string, size: number, more = "", charset = "utf-8") => `("TEXT" "${kind}" ("CHARSET" "${charset}"${more}) NIL NIL "${encoding}" ${size} 5 NIL NIL NIL NIL)`;

it("downloads many messages in a few requests, as their senders wrote them, and marks none as read", async t => {
  const file = '("APPLICATION" "PDF" ("NAME" "menu.pdf") NIL NIL "BASE64" 900 NIL ("ATTACHMENT" ("FILENAME" "menu.pdf")) NIL NIL)';
  const { client, asked } = await mailServer(t, 6, [
    { made: `(${part("PLAIN", "QUOTED-PRINTABLE", 40)}${file} "MIXED" ("BOUNDARY" "a") NIL NIL NIL)`, parts: { 1: "Caf=C3=A9 at=\r\n eight" } },
    { made: part("PLAIN", "7BIT", 30, "", "windows-1252"), parts: { 1: Buffer.from([0x80, 0x35, 0x20, 0xe9]) } },
    { made: part("PLAIN", "7BIT", 60, ' "FORMAT" "flowed"'), parts: { 1: "One line \r\nthat goes on.\r\n> Quoted \r\n> as well.\r\n-- \r\nAna" } },
    { made: part("HTML", "BASE64", 90), parts: { 1: Buffer.from("<p>Só HTML</p>").toString("base64") } },
    { made: part("PLAIN", "7BIT", 5_000_000), parts: { 1: "Very long. ".repeat(40_000) } },
    { made: part("PLAIN", "7BIT", 0), parts: {} },
  ]);
  const uids = [1, 2, 3, 4, 5, 6].map(seq => 1_200_000 + seq), { found, gone } = await downloadMail(client, { folder: "INBOX", uid_validity: "7", uids });
  assert.deepEqual(found.slice(0, 4).map(({ text, html, cut }) => [text, html, cut]), [["Café at eight", "", undefined], ["€5 é", "", undefined], ["One line that goes on.\n> Quoted as well.\n-- \nAna", "", undefined], ["", "<p>Só HTML</p>", undefined]]);
  assert.deepEqual([found[4]?.cut, found[4]!.text.length <= 200_000, found[4]!.text.startsWith("Very long."), found[5]?.text, found[5]?.cut], [true, true, true, "", undefined]);
  const { subject, from, unread, at, messageId, uidValidity, attachments } = found[0]!;
  assert.deepEqual([subject, from, unread, at, messageId, uidValidity], ["Mail 1", "Ana <ana@example.test>", true, Date.parse("2026-12-25T09:30:00Z") / 1_000, "<1@example.test>", "7"]);
  assert.deepEqual(attachments.map(({ part: place, filename }) => [place, filename]), [["2", "menu.pdf"]]);
  assert.deepEqual(gone, []);
  assert.ok(asked.length <= 4, `one request for what they are, and one for each place and size of text, not ${asked.length}`);
  assert.ok(asked.every(line => !/BODY\[|RFC822(?!\.SIZE)/.test(line)), "nothing is read in a way that marks it as read");
  await assert.rejects(downloadMail(client, { folder: "INBOX", uid_validity: "6", uids }), /Mailbox changed/);
  for (const bad of [[], ["1"], Array.from({ length: 101 }, (_, index) => index + 1)]) await assert.rejects(downloadMail(client, { folder: "INBOX", uid_validity: "7", uids: bad }), /which messages/);
});

it("asks only for what changed since the last overview, where the server counts its changes", async t => {
  const changes = { now: 5 }, { client, asked } = await mailServer(t, 30, [], undefined, changes);
  const [first] = await mailOverview(client, { folders: [{ folder: "INBOX" }], limit: 10 });
  assert.deepEqual([first?.messages?.length, first?.messages?.at(-1), first?.more, first?.uidValidity], [10, [1_200_030, Date.parse("2026-12-25T09:30:00Z") / 1_000, 0], true, "7"]);
  asked.length = 0;
  const [again] = await mailOverview(client, { folders: [{ folder: "INBOX", known: first!.token }], limit: 10 });
  assert.deepEqual([again?.messages, again?.token === first?.token, asked], [undefined, true, []]);
  const plain = await mailServer(t, 3, [], /EXAMINE "?Gone/), folders = [{ folder: "Gone" }, { folder: "INBOX", known: "7:1200004:3:" }];
  const [gone, inbox] = await mailOverview(plain.client, { folders, limit: 10 });
  assert.deepEqual([gone?.missing, inbox?.messages?.map(([uid, , marks]) => [uid - 1_200_000, marks])], [true, [[1, 1], [2, 0], [3, 1]]], "a server that doesn't count is always asked");
});
