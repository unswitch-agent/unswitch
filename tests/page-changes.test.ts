// Changing mail and events from their pages. One signed click stands for one exact change: these checks make sure it goes
// through without a second question, only once, and that nothing else can travel with it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { getBrokerClient, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import { hostedMailCalls, PageChanges } from "../server/broker/page-changes.ts";
import { connectDirectAccount, removeDirectAccountAsync } from "../server/connectors/direct/index.ts";
import { listDirectSecrets, syncDirectAccountsFromBroker, syncDirectConnections } from "../server/connectors/direct/store.ts";
import { mailPictures } from "../server/pages/mail-changes.ts";
import { keepOutgoing } from "../server/pages/outgoing-files.ts";
import { pageRoutes } from "../server/routes/pages.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import type { CalendarPage, InboxPage, PageAccount, PageEvent, PageMessage } from "../shared/pages.ts";
import { type MailChange, readMailChange } from "../shared/page-changes.ts";
import { pageAccount } from "../shared/pages.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { deferred } from "./helpers/deferred.ts";
import { mockMacCalendarEnrollment } from "./helpers/mac-calendar.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const at = Date.parse("2026-12-24T08:00:00Z");
type Asked = { op: string; args: Record<string, unknown> };

async function window(t: TestContext) {
  resetUser(LOCAL_USER);
  const cards: string[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => { cards.push(p.category); return "deny"; } });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  broker.broker["transactions"].grants.revoke();
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes).route("/api", pageRoutes);
  const open = async () => {
    const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
    return async (path: string, body: object, method = "POST") => {
      const response = await browser.request("/api/" + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, json: await response.json() as Record<string, unknown> };
    };
  };
  return { broker, cards, send: await open() };
}

async function mailbox(t: TestContext) {
  const w = await window(t);
  const account = await w.broker.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount",
    { app: "imap-mail", imapHost: "in.example.test", smtpHost: "out.example.test", email: "reader@example.test", password: "fixture-password" });
  assert.ok(await syncDirectAccountsFromBroker());
  syncDirectConnections(LOCAL_USER, "imap-mail");
  const asked: Asked[] = [];
  let answer = (op: string): unknown => op === "search" ? [3, 2, 1].map(uid => ({ uid, uidValidity: "7", receivedAt: at + uid * 60_000, date: "", from: "Ana Sousa <ana@example.test>", to: "", subject: "Dinner " + uid, unread: uid > 1, flagged: false }))
    : op === "placement" ? { folder: "Trash", kind: "delete" } : op === "send" ? { visible: { accepted: ["ana@example.test"], rejected: [], unconfirmed: [] }, blind: { accepted: 0, rejected: 0, unconfirmed: 0 } } : { note: "ok" };
  t.mock.method(DirectAccounts.prototype, "directMailOp", async (params: Asked) => {
    // The page reads the newest messages ahead, which has checks of its own in inbox-page.test.ts.
    if (params.op === "readBatch") return [];
    asked.push({ op: params.op, args: params.args });
    return answer(params.op);
  });
  const who: PageAccount = { app: "imap-mail", accountId: account.id, connectedAt: account.connectedAt };
  const page = (await w.send("pages/inbox/accounts", { accounts: [who], show: true }, "PUT")).json as unknown as InboxPage;
  asked.length = 0;
  const direct = (op: string, args: object, { from = who, check = () => {} }: { from?: PageAccount; check?: () => void | Promise<void> } = {}) =>
    withProviderDispatch(check, undefined, () => getBrokerClient().call("direct.mailOp", { ...from, op, args }), () => op === "send" ? "send" : op === "delete" ? "delete" : "write");
  return { ...w, asked, who, rows: page.sources[0]?.messages ?? [], direct, answers: (next: typeof answer) => { answer = next; } };
}
const refs = (rows: readonly PageMessage[]) => rows.map(row => row.ref);

it("carries out one clicked mail change without another question", { timeout: 20_000 }, async t => {
  const f = await mailbox(t);
  const { status } = await f.send("pages/inbox/changes", { account: f.who, do: "read", refs: refs(f.rows.slice(0, 2)) });
  assert.equal(status, 200);
  assert.deepEqual(f.asked, [{ op: "update", args: { folder: "INBOX", uids: [3, 2], uid_validity: "7", action: "mark_read" } }], "two messages in one request");
  f.asked.length = 0;
  assert.equal((await f.send("pages/inbox/changes", { account: f.who, do: "trash", refs: refs(f.rows.slice(0, 1)) })).status, 200);
  assert.deepEqual(f.asked, [{ op: "placement", args: { action: "trash" } },
    { op: "delete", args: { folder: "INBOX", uids: [3], uid_validity: "7", reviewedPlacement: { folder: "Trash", kind: "delete" } } }]);
  assert.deepEqual(user(LOCAL_USER).pages?.inbox, [f.who]);
  assert.deepEqual(f.cards, [], "the click was the permission");
});

it("says how to take a change back, and that is a click of its own", { timeout: 20_000 }, async t => {
  const f = await mailbox(t);
  f.answers(op => op === "placement" ? { folder: "Trash", kind: "delete" } : { note: "ok", moved: { folder: "Trash", uidValidity: "3", uids: [41, 42] } });
  const { json } = await f.send("pages/inbox/changes", { account: f.who, do: "trash", refs: refs(f.rows.slice(0, 2)) });
  const undo = [{ account: f.who, do: "move", to: "INBOX", refs: [41, 42].map(uid => JSON.stringify(["Trash", uid, "3"])) }];
  assert.deepEqual(json.undo, undo);
  f.asked.length = 0;
  f.answers(op => op === "placement" ? { folder: "INBOX", kind: "share" } : { note: "ok" });
  const back = await f.send("pages/inbox/changes", undo[0]!);
  assert.deepEqual([back.status, Object.keys(back.json)], [200, ["ok", "revision"]], "this server didn't say where they went, so it can't be offered again");
  assert.deepEqual(f.asked, [{ op: "placement", args: { action: "move", destination_folder: "INBOX" } },
    { op: "update", args: { folder: "Trash", uids: [41, 42], uid_validity: "3", action: "move", destination_folder: "INBOX", reviewedPlacement: { folder: "INBOX", kind: "share" } } }]);
  f.answers(op => op === "placement" ? { folder: "Trash", kind: "delete" } : { note: "ok", moved: { folder: "Trash", uidValidity: "3", uids: [41] } });
  assert.equal((await f.send("pages/inbox/changes", { account: f.who, do: "trash", refs: refs(f.rows) })).json.undo, undefined, "half of it back is not offered");
});

it("moves Gmail messages between labels, and back", () => {
  const account = { app: "gmail", accountId: "ca_gmail_primary" } as const, refs = ["msg_fixture_0001"];
  const labels = (change: Omit<MailChange, "account" | "refs">) => {
    const read = readMailChange({ account, refs, ...change });
    assert.ok(read);
    const [[call] = []] = hostedMailCalls(read);
    const { addLabelIds, removeLabelIds } = call?.args ?? {};
    return [call?.slug, addLabelIds, removeLabelIds];
  };
  const modify = "GMAIL_BATCH_MODIFY_MESSAGES";
  assert.deepEqual(labels({ do: "archive" }), [modify, undefined, ["INBOX"]]);
  assert.deepEqual(labels({ do: "move", to: "INBOX" }), [modify, ["INBOX"], undefined], "an archived message goes back to the inbox");
  assert.deepEqual(labels({ do: "move", to: "INBOX", from: "TRASH" }), [modify, ["INBOX"], ["TRASH"]]);
  assert.deepEqual(labels({ do: "move", to: "Label_2", from: "Label_1" }), [modify, ["Label_2"], ["Label_1"]]);
  assert.deepEqual(labels({ do: "move", to: "Label_2", from: "STARRED" }), [modify, ["Label_2"], undefined], "a star is not a place");
  assert.deepEqual(labels({ do: "move", to: "SENT", from: "TRASH" }), [modify, undefined, ["TRASH"]], "Gmail keeps its own labels");
  assert.throws(() => labels({ do: "move", to: "SENT", from: "DRAFT" }));
  assert.equal(readMailChange({ account: { app: "imap-mail", accountId: "a" }, do: "move", refs: [JSON.stringify(["INBOX", 1, "7"])], to: "Travel", from: "INBOX" }), undefined);
});

it("sends exactly the mail the person signed", { timeout: 20_000 }, async t => {
  const f = await mailbox(t);
  const mail = { account: f.who, to: "ana@example.test", cc: "", bcc: "", subject: "Re: Dinner", text: "Eight is fine.", answers: "<msg_fixture_0001@example.test>" };
  assert.equal((await f.send("pages/inbox/send", mail)).status, 200);
  assert.deepEqual(f.asked, [{ op: "send", args: { to: "ana@example.test", subject: "Re: Dinner", body: "Eight is fine.", in_reply_to: "<msg_fixture_0001@example.test>" } }]);
  // The runtime alone can't send the same words again, or anything else.
  await assert.rejects(f.direct("send", f.asked[0]!.args));
  assert.equal(f.asked.length, 1);
  assert.equal(f.cards.length, 1, "without a click it is reviewed like any other message");
  f.answers(() => ({ failure: "unconfirmed" }));
  const unsure = await f.send("pages/inbox/send", { ...mail, subject: "Re: Dinner again" });
  assert.deepEqual([unsure.status, unsure.json], [200, { ok: false, failure: "unconfirmed" }], "nobody can tell whether it left, so the page says so");
  f.answers(() => ({ failure: "blocked", code: "552 5.7.0" }));
  assert.deepEqual((await f.send("pages/inbox/send", mail)).json, { ok: false, failure: "blocked", code: "552 5.7.0" });
  f.answers(() => ({ found: "<fixture-0002@example.test>" }));
  assert.deepEqual((await f.send("pages/inbox/send", mail)).json, { ok: true }, "it was in Sent Mail");
});

it("keeps exactly the message the person signed as a draft, with its files", { timeout: 20_000 }, async t => {
  const f = await mailbox(t);
  const content = Buffer.from("the plan"), sha256 = createHash("sha256").update(content).digest("hex");
  keepOutgoing(content);
  const mail = { account: f.who, to: "ana@example.test", cc: "", bcc: "cy@example.test", subject: "Dinner", text: "Eight?", html: "<div><strong>Eight?</strong></div>", files: [{ name: "plan.txt", type: "text/plain", bytes: content.length, sha256 }] };
  const placement = { folder: "Drafts", kind: "share" };
  f.answers(op => op === "placement" ? placement : { folder: "Drafts" });
  const { status, json } = await f.send("pages/inbox/drafts", mail);
  assert.deepEqual([status, json], [200, { ok: true }]);
  assert.deepEqual(f.asked, [{ op: "placement", args: { action: "draft" } }, { op: "draft", args: { to: "ana@example.test", bcc: "cy@example.test", subject: "Dinner", body: "Eight?", html: "<div><strong>Eight?</strong></div>",
    attachments: [{ filename: "plan.txt", contentType: "text/plain", contentBase64: content.toString("base64"), sha256 }], reviewedPlacement: placement } }]);
  assert.deepEqual(f.cards, [], "the click was the permission");
  assert.equal((await f.send("pages/inbox/drafts", mail)).status, 410, "its files are gone from here once it is kept");
  // A click on Save as draft never sends, and the other way round. A hosted account can't take one from here.
  const plain = { ...mail, files: undefined }, asks = (path: string, op: "send" | "draft") => {
    const changes = new PageChanges(), body = JSON.parse(JSON.stringify(plain)) as unknown;
    changes.authorize("POST", "/api/pages/inbox/" + path, body, () => true)?.();
    return changes.direct(op === "send" ? "send" : "write", { ...f.who, op, args: { to: mail.to, bcc: mail.bcc, subject: mail.subject, body: mail.text, html: mail.html } }) !== undefined;
  };
  assert.deepEqual([asks("drafts", "draft"), asks("send", "send"), asks("drafts", "send"), asks("send", "draft")], [true, true, false, false]);
  assert.equal(new PageChanges().authorize("POST", "/api/pages/inbox/drafts", { ...JSON.parse(JSON.stringify(plain)), account: { app: "gmail", accountId: "ca_gmail_primary" } }, () => true), undefined);
});

it("counts the blind copies that weren't delivered, and never names them", { timeout: 20_000 }, async t => {
  const f = await mailbox(t);
  const mail = { account: f.who, to: "ana@example.test", cc: "bo@example.test", bcc: "cy@example.test, di@example.test, eva@example.test", subject: "Dinner", text: "Eight?" };
  const none = { accepted: 0, rejected: 0, unconfirmed: 0 }, all = { accepted: ["ana@example.test", "bo@example.test"], rejected: [], unconfirmed: [] };
  for (const [visible, blind, expected] of [
    [all, { ...none, accepted: 3 }, {}],
    [all, { accepted: 1, rejected: 1, unconfirmed: 1 }, { missedBlind: 2 }],
    [{ accepted: ["ana@example.test"], rejected: ["bo@example.test"], unconfirmed: [] }, { ...none, rejected: 3 }, { missed: ["bo@example.test"], missedBlind: 3 }],
    [{ accepted: [], rejected: ["bo@example.test"], unconfirmed: ["ana@example.test"] }, { ...none, accepted: 3 }, { missed: ["bo@example.test", "ana@example.test"] }],
  ] as const) {
    f.answers(() => ({ visible, blind }));
    const { status, json } = await f.send("pages/inbox/send", { ...mail, subject: `Dinner ${JSON.stringify(blind)}` });
    assert.deepEqual([status, json], [200, { ok: true, ...expected }]);
    assert.doesNotMatch(JSON.stringify(json), /cy@|di@|eva@/);
  }
});

it("lets a click stand for that change alone, once, for a minute, in that window", () => {
  const account: PageAccount = { app: "imap-mail", accountId: "one", connectedAt: 1 };
  const ref = JSON.stringify(["INBOX", 4, "7"]), body = { account, do: "archive", refs: [ref] };
  const plan = (over: object = {}, args: object = {}) => ({ ...account, op: "update", args: { folder: "INBOX", uids: [4], uid_validity: "7", action: "archive", ...args }, ...over });
  let live = true;
  const click = (value: unknown = body, path = "/api/pages/inbox/changes", method = "POST") => { const changes = new PageChanges(); changes.authorize(method, path, value, () => live)?.(); return changes; };
  assert.ok(click().direct("write", plan({}, { reviewedPlacement: { folder: "Archive", kind: "share" } })), "the vault finds the folder itself");
  const once = click();
  assert.ok(once.direct("write", plan()));
  assert.equal(once.direct("write", plan()), undefined, "used up");
  for (const [other, why] of [[plan({ accountId: "two" }), "another account"], [plan({ connectedAt: 2 }), "a replaced account"], [plan({}, { uids: [4, 5] }), "one more message"],
    [plan({}, { action: "mark_read" }), "another action"], [plan({}, { permanently_delete: true }), "an extra wish"], [plan({}, { folder: "Work" }), "another folder"], [plan({ op: "delete" }), "another operation"]] as const)
    assert.equal(click().direct("write", other), undefined, why);
  for (const value of [{ ...body, extra: 1 }, { ...body, refs: [] }, { ...body, refs: [ref, ref] }, { ...body, refs: ["../4"] }, { ...body, do: "purge" }, { ...body, do: "move" }, { ...body, to: "Work" }, { ...body, account: { ...account, app: "slack" } }, null])
    assert.equal(click(value).direct("write", plan()), undefined, JSON.stringify(value));
  assert.equal(click(body, "/api/pages/inbox/send").direct("write", plan()), undefined);
  assert.equal(click(body, undefined, "PUT").direct("write", plan()), undefined);
  live = false;
  assert.equal(click().direct("write", plan()), undefined, "signed out");
  live = true;
  const clearing = click();
  clearing.clear();
  assert.equal(clearing.direct("write", plan()), undefined, "locked or reset");
});

it("forgets a click after a minute", t => {
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const account = { app: "imap-mail", accountId: "one", connectedAt: 1 };
  const changes = new PageChanges();
  changes.authorize("POST", "/api/pages/inbox/changes", { account, do: "read", refs: [JSON.stringify(["INBOX", 4, "7"])] }, () => true)?.();
  t.mock.timers.tick(60_001);
  assert.equal(changes.direct("write", { ...account, op: "update", args: { folder: "INBOX", uids: [4], uid_validity: "7", action: "mark_read" } }), undefined);
});

/** One click that marks a message as read, on a clock that only moves when a check says so. Every card is declined. */
async function readClick(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const f = await mailbox(t);
  const { pages } = f.broker.broker["transactions"], take = pages.direct.bind(pages);
  let matched = false;
  t.mock.method(pages, "direct", (...request: Parameters<typeof take>) => {
    const expires = take(...request);
    matched ||= expires !== undefined;
    return expires;
  });
  const connect = (email: string) => f.broker.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount",
    { app: "imap-mail", imapHost: "in.example.test", smtpHost: "out.example.test", email, password: "fixture-password" });
  const other = await connect("other@example.test");
  const clicked = { folder: "INBOX", uids: [3], uid_validity: "7", action: "mark_read" };
  const request = (over: object = {}, more?: Parameters<typeof f.direct>[2]) => f.direct("update", { ...clicked, ...over }, more).then(() => "sent", (error: Error) => error.message);
  /** Stops the clicked request after it matched, right before it would be sent. `finish` lets it go on. */
  const held = async () => {
    const reached = deferred<true>(), resume = deferred();
    let left = 2; // The vault asks once the click matches, and again as the last thing before it sends.
    const answer = request({}, { check: () => { if (matched && !--left) { reached.resolve(true); return resume.promise; } } });
    assert.equal(await Promise.race([reached.promise, answer]), true, "it matched and waits");
    return { finish: () => { resume.resolve(); return answer; } };
  };
  const click = pages.authorize("POST", "/api/pages/inbox/changes", { account: f.who, do: "read", refs: [f.rows[0]!.ref] }, () => true);
  assert.ok(click);
  click();
  return { ...f, request, held, wait: (ms: number) => t.mock.timers.tick(ms), replace: () => connect("reader@example.test"), other: { ...f.who, accountId: other.id, connectedAt: other.connectedAt } };
}

it("lets one click through once, to its own account, before its minute is over", { timeout: 60_000 }, async t => {
  // Each count is a check of its own, so a planted fault shows which one notices it. See scripts/check-authorization-mutations.mjs.
  const when = (name: string, [calls, cards]: [number, number], play: (f: Awaited<ReturnType<typeof readClick>>) => Promise<unknown>) => t.test(name, async t => {
    const f = await readClick(t);
    await play(f);
    await t.test("provider calls", () => assert.equal(f.asked.length, calls));
    await t.test("approval cards", () => assert.equal(f.cards.length, cards));
  });
  await when("a request at 59,999 ms", [1, 0], f => { f.wait(59_999); return f.request(); });
  await when("a request at 60,000 ms", [0, 1], f => { f.wait(60_000); return f.request(); });
  await when("matched at 59,999 ms and sent at 60,000 ms", [0, 0], async f => {
    f.wait(59_999);
    const first = await f.held();
    f.wait(1);
    await first.finish();
  });
  await when("two requests for the same click", [1, 1], async f => {
    const first = await f.held();
    await f.request();
    assert.equal(await first.finish(), "sent", "the one that matched still goes out");
  });
  await when("another connected account", [0, 1], f => f.request({}, { from: f.other }));
  await when("another message", [0, 1], f => f.request({ uids: [2] }));
  await when("another action", [0, 1], f => f.request({ action: "mark_unread" }));
  await when("the account replaced before matching", [0, 0], async f => {
    await f.replace();
    assert.match(await f.request(), /connection changed/);
  });
  await when("the account replaced between matching and sending", [0, 0], async f => {
    const first = await f.held();
    await f.replace();
    assert.match(await first.finish(), /connection changed/);
  });
});

it("never lends a click to a chat or a task", { timeout: 20_000 }, async t => {
  const f = await mailbox(t);
  const { pages } = f.broker.broker["transactions"];
  const args = { folder: "INBOX", uids: [3], uid_validity: "7", action: "mark_read" };
  const click = () => pages.authorize("POST", "/api/pages/inbox/changes", { account: f.who, do: "read", refs: [f.rows[0]!.ref] }, () => true)?.();
  click();
  await assert.rejects(withScheduledDispatch("page-inbox." + "a".repeat(64), true, () => f.direct("update", args)), "the page's own permission is for looking");
  await assert.rejects(withScheduledDispatch("sch_1." + "a".repeat(64), true, () => f.direct("update", args)));
  assert.deepEqual(f.asked, []);
  await f.direct("update", args);
  assert.equal(f.asked.length, 1, "the click was still there for the page");
});

it("refuses a change when the connection only reads, is off, or is not on the page", { timeout: 20_000 }, async t => {
  const f = await mailbox(t);
  const conn = user(LOCAL_USER).connections.find(item => item.app === "imap-mail")!;
  const change = { account: f.who, do: "read", refs: refs(f.rows.slice(0, 1)) };
  conn.access = "read";
  assert.equal((await f.send("pages/inbox/changes", change)).status, 403);
  conn.access = "ask";
  await f.send("pages/inbox/accounts", { accounts: [f.who], show: false }, "PUT");
  assert.notEqual((await f.send("pages/inbox/changes", change)).status, 200);
  assert.deepEqual(f.asked, []);
});

const soon = (days: number, time = "09:00:00.000") => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10) + (time && `T${time}Z`);

it("adds, changes and deletes Mac events with a click each", { timeout: 20_000 }, async t => {
  const f = await window(t);
  const work = await mockMacCalendarEnrollment(t, f.broker.client)("Work");
  const asked: Record<string, unknown>[] = [];
  const key = "1".repeat(64), version = "f".repeat(64), series = "e".repeat(64);
  t.mock.method(MacCalendar.prototype, "run", async ({ id: _id, ...input }: Record<string, unknown>) => {
    if (input.op !== "list") { asked.push(input); return { ok: true }; }
    return { events: [{ key, version, summary: "Dentist", start: soon(1), end: soon(1, "10:00:00.000"), editable: true }, { key: "2".repeat(64), version, summary: "Standup", start: soon(1), end: soon(1, "09:15:00.000"), editable: false },
      ...[{ repeats: "series", series }, { repeats: "alone", series }, { guests: 2 }, { guests: 3, change: false }].map((more, index) => ({ key: String(index + 3).repeat(64), version, summary: "New " + index, start: soon(2 + index), end: soon(2 + index, "10:00:00.000"), editable: false, change: true, ...more }))] };
  });
  const conn = user(LOCAL_USER).connections.find(item => item.app === "mac-calendar")!;
  const account = pageAccount(conn, conn.accounts!.find(item => item.id === work.id)!)!;
  const page = (await f.send("pages/calendar/accounts", { accounts: [account], show: true }, "PUT")).json as unknown as CalendarPage;
  const [dentist, standup, weekly, alone, meeting, invited] = page.sources[0]!.events as [PageEvent, PageEvent, PageEvent, PageEvent, PageEvent, PageEvent];
  assert.deepEqual([dentist.ref, dentist.fixed, standup.ref, standup.fixed], [{ key, version, start: soon(1) }, undefined, undefined, "repeats"], "an older helper doesn't say how it repeats");
  assert.deepEqual([weekly, alone, meeting, invited].map(({ ref, repeats, guests, fixed }) => [ref && "series" in ref, repeats, guests, fixed]),
    [[true, "series", undefined, undefined], [true, "alone", undefined, undefined], [false, undefined, { count: 2 }, undefined], [undefined, undefined, { count: 3 }, "invited"]]);
  const event = { title: "Dentist", start: soon(2), end: soon(2, "10:00:00.000") };
  assert.equal((await f.send("pages/calendar/changes", { account, do: "edit", ref: dentist.ref, event, only: ["start", "end"] })).status, 200);
  assert.equal((await f.send("pages/calendar/changes", { account, do: "delete", ref: dentist.ref })).status, 200);
  assert.equal((await f.send("pages/calendar/changes", { account, do: "create", event: { title: "Offsite", start: soon(3, ""), end: soon(4, ""), place: "Lisbon" } })).status, 200);
  assert.deepEqual(asked, [
    { op: "edit", key, originalStart: soon(1), version, changes: { start: soon(2), end: soon(2, "10:00:00.000") } }, { op: "delete", key, originalStart: soon(1), version },
    { op: "create", title: "Offsite", start: soon(3, ""), end: soon(5, ""), location: "Lisbon" }]);
  asked.length = 0;
  const later = { title: "New", start: soon(2, "11:00:00.000"), end: soon(2, "12:00:00.000") }, times = ["start", "end"];
  assert.equal((await f.send("pages/calendar/changes", { account, do: "edit", ref: weekly.ref, event: later, only: times, which: "all" })).status, 200);
  assert.equal((await f.send("pages/calendar/changes", { account, do: "delete", ref: alone.ref, which: "one" })).status, 200);
  assert.equal((await f.send("pages/calendar/changes", { account, do: "edit", ref: meeting.ref, event: later, only: times, guests: meeting.guests })).status, 200);
  const changes = { start: later.start, end: later.end }, which = (n: number) => ({ key: String(n).repeat(64), version });
  assert.deepEqual(asked, [{ op: "edit", ...which(3), originalStart: soon(2), span: "all", changes }, { op: "delete", ...which(4), originalStart: soon(3), span: "one" }, { op: "edit", ...which(5), originalStart: soon(4), guests: 2, changes }]);
  assert.equal((await f.send("pages/calendar/changes", { account, do: "delete", ref: weekly.ref })).status, 400, "it has to say which ones");
  assert.deepEqual(f.cards, []);
  // A chat has no click to show. Even a saved choice for this event doesn't cover its guests.
  await assert.rejects(withProviderDispatch(() => {}, undefined, () => getBrokerClient().call("direct.macCalendarOp", { ...account, mac: { op: "edit", ...which(5), originalStart: soon(4), guests: 2, changes } }), () => "invite"));
  assert.equal(f.cards.length, 1);
});

const prop = (contents: string) => `<d:propstat><d:prop>${contents}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
const row = (path: string, contents: string) => `<d:response><d:href>${path}</d:href>${prop(contents)}</d:response>`;
const multi = (...rows: string[]) => new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows.join("")}</d:multistatus>`, { status: 207, headers: { "content-type": "application/xml" } });
const stamp = (value: string) => value.replace(/[-:]|\.\d{3}/g, "");
const ics = (uid: string, title: string, ...more: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", "BEGIN:VEVENT", "UID:" + uid, "SUMMARY:" + title, "DTSTAMP:20261201T090000Z",
  "DTSTART:" + stamp(soon(1)), "DTEND:" + stamp(soon(1, "10:00:00.000")), "DESCRIPTION:Bring the plan", ...more, "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

it("changes one CalDAV event and keeps the rest of it", { timeout: 20_000 }, async t => {
  const f = await window(t);
  const writes: { method: string; url: string; body: string; headers: Headers }[] = [];
  let stored = ics("one", "Dentist");
  f.broker.setProviderFetch(async (url, init) => {
    const method = String(init?.method), body = String(init?.body ?? ""), address = String(url);
    if (method === "REPORT") return multi(row("/calendars/main/one.ics", `<d:getetag>"1"</d:getetag><c:calendar-data>${stored}</c:calendar-data>`),
      row("/calendars/main/two.ics", `<d:getetag>"2"</d:getetag><c:calendar-data>${ics("two", "Review", "ORGANIZER:mailto:me@example.test", "ATTENDEE:mailto:ana@example.test")}</c:calendar-data>`));
    if (method === "GET") return new Response(stored, { status: 200, headers: { "content-type": "text/calendar", etag: `"1"` } });
    if (method === "PUT" || method === "DELETE") { writes.push({ method, url: address, body, headers: new Headers(init?.headers) }); return new Response(null, { status: new Headers(init?.headers).has("if-none-match") ? 201 : 204 }); }
    if (body.includes("current-user-principal")) return multi(row("/dav/", "<d:current-user-principal><d:href>/people/me/</d:href></d:current-user-principal>"));
    if (body.includes("calendar-home-set")) return multi(row("/people/me/", "<c:calendar-home-set><d:href>/calendars/</d:href></c:calendar-home-set>"));
    return multi(row("/calendars/main/", `<d:displayname>Main</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>`));
  });
  await connectDirectAccount(LOCAL_USER, "caldav-calendar", { caldavUrl: "https://calendar.example.test/dav/", email: "me@example.test", password: "fixture-password" });
  const [secret] = listDirectSecrets("caldav-calendar");
  assert.ok(secret);
  t.after(() => removeDirectAccountAsync(LOCAL_USER, "caldav-calendar", secret.id).catch(() => {}));
  const account: PageAccount = { app: "caldav-calendar", accountId: secret.id, connectedAt: secret.connectedAt };
  const page = (await f.send("pages/calendar/accounts", { accounts: [account], show: true }, "PUT")).json as unknown as CalendarPage;
  const [source] = page.sources, one = source!.events.find(event => event.title === "Dentist")!, two = source!.events.find(event => event.title === "Review")!;
  assert.deepEqual([one.notes, one.guests, two.guests, two.fixed], ["Bring the plan", undefined, { count: 1, who: ["ana@example.test"] }, undefined], "it says who may hear of a change");
  assert.deepEqual(source!.calendars?.map(({ name }) => name), ["Main"]);
  const edit = { account, do: "edit", ref: one.ref, event: { title: "Dentist, Rua Augusta", start: one.start, end: one.end, notes: one.notes }, only: ["title"] };
  assert.equal((await f.send("pages/calendar/changes", edit)).status, 200);
  assert.equal(writes.length, 1);
  assert.match(writes[0]!.body, /SUMMARY:Dentist\\, Rua Augusta/);
  assert.match(writes[0]!.body, /TRIGGER:-PT10M/, "the reminder stays");
  assert.equal(writes[0]!.headers.get("if-match"), `"1"`, "someone else's newer version is never replaced");
  const create = { account, do: "create", calendar: source!.calendars![0]!.url, event: { title: "Offsite", start: soon(3, ""), end: soon(4, "") } };
  assert.equal((await f.send("pages/calendar/changes", create)).status, 200);
  assert.match(writes[1]!.body, new RegExp("DTEND;VALUE=DATE:" + stamp(soon(5, ""))));
  assert.equal(writes[1]!.headers.get("if-none-match"), "*");
  assert.equal((await f.send("pages/calendar/changes", { account, do: "delete", ref: one.ref })).status, 200);
  assert.deepEqual(writes.map(({ method }) => method), ["PUT", "PUT", "DELETE"]);
  assert.deepEqual(f.cards, []);
  // The file says something else than the person saw: it is not the clicked change any more.
  stored = ics("one", "Dentist").replace("Bring the plan", "Pay first");
  await f.send("pages/calendar/changes", edit);
  assert.equal(writes.length, 3);
  // Guests are told only when the person saw who they are.
  stored = ics("two", "Review", "ORGANIZER:mailto:me@example.test", "ATTENDEE:mailto:ana@example.test");
  const review = { ...edit, ref: two.ref, event: { ...edit.event, title: "Review, part two" } };
  assert.equal((await f.send("pages/calendar/changes", review)).status, 404);
  assert.equal((await f.send("pages/calendar/changes", { ...review, guests: { count: 1, who: ["tom@example.test"] } })).status, 404);
  assert.equal(writes.length, 3);
  assert.equal((await f.send("pages/calendar/changes", { ...review, guests: two.guests })).status, 200);
  assert.match(writes[3]!.body, /SUMMARY:Review\\, part two/);
  assert.equal((await f.send("pages/calendar/changes", { account, do: "delete", ref: two.ref, guests: two.guests })).status, 200);
  assert.deepEqual([writes[4]!.method, new URL(writes[4]!.url).pathname], ["DELETE", "/calendars/main/two.ics"]);
  assert.deepEqual(f.cards, []);
  // At another time, the calendar still says which event it is.
  const early = { start: soon(1, "08:00:00.000"), end: soon(1, "10:00:00.000") };
  stored = ics("one", "Review").replace("DTSTART:" + stamp(soon(1)), "DTSTART:" + stamp(early.start));
  const after = (await f.send("pages/calendar/changes", { ...edit, event: { ...edit.event, ...early, title: "Review" } })).json as unknown as CalendarPage;
  const [now, still] = after.sources[0]?.events ?? [];
  assert.deepEqual([now?.start, now?.identity, still?.id, still?.identity], [early.start, one.identity, two.id, two.identity]);
  assert.ok(one.identity && two.identity && one.identity !== two.identity && now?.id !== one.id);
});

it("matches a new calendar file by what it says", () => {
  const account: PageAccount = { app: "caldav-calendar", accountId: "one", connectedAt: 1 }, calendar = "https://calendar.example.test/main/", url = calendar + "one.ics";
  const event = { title: "Dentist", start: soon(1), end: soon(1, "10:00:00.000"), notes: "Bring the plan" };
  const click = () => { const changes = new PageChanges(); changes.authorize("POST", "/api/pages/calendar/changes", { account, do: "create", calendar, event }, () => true)?.(); return changes; };
  const put = (over: object = {}) => ({ ...account, url, method: "PUT", headers: { "If-None-Match": "*" }, body: ics("one", "Dentist"), ...over });
  assert.ok(click().direct("write", put()));
  assert.equal(click().direct("invite", put()), undefined, "guests would be told");
  for (const over of [{ url: "https://calendar.example.test/other/one.ics" }, { headers: { "If-Match": `"2"` } }, { headers: {} }, { body: ics("one", "Dentist, moved") }, { body: ics("one", "Dentist", "RRULE:FREQ=DAILY") }, { body: "nonsense" }, { method: "DELETE" }]) {
    assert.equal(click().direct("write", put(over)), undefined, JSON.stringify(over).slice(0, 80));
  }
});

it("asks Composio for exactly the operation the click names", { timeout: 20_000 }, async t => {
  const f = await window(t);
  const { broker } = f;
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  t.after(() => broker.vault.writeBlob("composio:oauth", undefined));
  const sent: { tool_slug: string; arguments: object }[] = [];
  t.mock.method(broker.broker["composio"], "composioCallTool", async (_name: string, args: { tools: typeof sent }) => { sent.push(...args.tools); return { text: "", structured: {} }; });
  const account = { app: "gmail", accountId: "ca_gmail_primary" };
  const { pages } = broker.broker["transactions"];
  const click = (path: string, body: object) => pages.authorize("POST", "/api/pages/" + path, { account, ...body }, () => true)?.();
  const ask = (tool_slug: string, args: object, id = account.accountId) => withProviderDispatch(() => {}, undefined, () => getBrokerClient().call("composio.callTool", {
    name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { sync_response_to_workbench: false, tools: [{ tool_slug, arguments: args, account: id }] } }));
  const labels = { userId: "me", messageIds: ["msg_fixture_0001"], removeLabelIds: ["INBOX"] };
  click("inbox/changes", { do: "archive", refs: ["msg_fixture_0001"] });
  await assert.rejects(ask("GMAIL_BATCH_MODIFY_MESSAGES", { ...labels, messageIds: ["msg_fixture_0002"] }));
  await assert.rejects(ask("GMAIL_BATCH_MODIFY_MESSAGES", labels, "ca_gmail_other"));
  await ask("GMAIL_BATCH_MODIFY_MESSAGES", labels);
  await assert.rejects(ask("GMAIL_BATCH_MODIFY_MESSAGES", labels), "once");
  click("inbox/send", { to: "Ana <ana@example.test>", cc: "", bcc: "", subject: "Hi", text: "Hello" });
  await ask("GMAIL_SEND_EMAIL", { user_id: "me", recipient_email: "ana@example.test", subject: "Hi", body: "Hello", is_html: false });
  assert.deepEqual(sent.map(item => item.tool_slug), ["GMAIL_BATCH_MODIFY_MESSAGES", "GMAIL_SEND_EMAIL"]);
});

it("asks for no more pictures of a message once they are too large together", { timeout: 20_000 }, async t => {
  await window(t);
  const asked: string[] = [], data = "A".repeat(9_000_000);
  t.mock.method(getBrokerClient(), "call", async (_op: string, { url }: { url: string }) => { asked.push(url); return { type: "image/png", data }; });
  const { pictures } = await mailPictures(Array.from({ length: 40 }, (_, index) => `https://news.example.com/${index}.png`));
  assert.equal(Object.keys(pictures).length, 4);
  assert.ok(asked.length <= 4 + 6, `only those that were on their way already: ${asked.length}`);
});
