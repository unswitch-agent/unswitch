// The Calendar page reads accounts by itself. These checks follow one choice from the signed click to the vault and back.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { withChatDispatch, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import { PERSON_REQUIRED } from "../server/broker/protocol.ts";
import { removeDirectAccountAsync, syncDirectAccountsFromBroker } from "../server/connectors/direct/store.ts";
import { refreshCalendar } from "../server/pages/calendar.ts";
import type { HostedRead } from "../server/pages/hosted.ts";
import { hostedCalendar } from "../server/pages/hosted-calendar.ts";
import { noticeChange } from "../server/pages/noticed-changes.ts";
import { forgetDisconnected, shownPages } from "../server/pages/shown-accounts.ts";
import { pageRoutes } from "../server/routes/pages.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { DATA_DIR, flush, flushIfDirty, LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import type { DispatchPermissions } from "../shared/dispatch-permissions.ts";
import type { CalendarPage, CalendarSource, NothingNew, PageAccount } from "../shared/pages.ts";
import { pageAccount, pageEvents, sameCalendarTwice } from "../shared/pages.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { mockMacCalendarEnrollment } from "./helpers/mac-calendar.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const soon = (days: number, time = "09:00:00.000") => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10) + (time && `T${time}Z`);
const row = (n: number, over: object = {}) => ({ key: String(n).repeat(64), version: "f".repeat(64), summary: "Meeting " + n, start: soon(n), end: soon(n, "10:00:00.000"), editable: true, ...over });

async function fixture(t: TestContext) {
  resetUser(LOCAL_USER);
  const cards: string[] = [];
  let verdict: "deny" | "once" = "deny";
  const broker = startTestBroker({ reviewPermissionForTest: async p => { cards.push(p.category); return verdict; } });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  broker.client.onAnswer(noticeChange);
  broker.broker["transactions"].grants.revoke();
  const enroll = mockMacCalendarEnrollment(t, broker.client);
  const work = await enroll("Work"), personal = await enroll("Personal");
  const reads: string[] = [], written: string[] = [];
  let answer: (id: string) => unknown = () => [row(1), row(2)];
  t.mock.method(MacCalendar.prototype, "run", async (input: Record<string, unknown>) => {
    if (verdict === "once" && input.op !== "list") { written.push(String(input.op)); return { ok: true }; }
    assert.equal(input.op, "list", "a page only lists");
    reads.push(String(input.id));
    return { events: await answer(String(input.id)) };
  });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes).route("/api", settingsRoutes).route("/api", connectionRoutes).route("/api", pageRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const send = (path: string, body: object, method: string) => browser.request("/api/" + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const conn = user(LOCAL_USER).connections.find(item => item.app === "mac-calendar")!;
  const known = (id: string): PageAccount => pageAccount(conn, conn.accounts!.find(item => item.id === id)!)!;
  const show = async (accounts: PageAccount[], on = true) => {
    const response = await send("pages/calendar/accounts", { accounts, show: on }, "PUT");
    return { status: response.status, page: await response.json() as CalendarPage };
  };
  const saved = async () => (await broker.client.call<DispatchPermissions>("permissions.list")).saved;
  /** As the assistant does it, once the person said yes. */
  const create = (account: PageAccount) => {
    verdict = "once";
    return withChatDispatch("chat_fixture", () => withProviderDispatch(() => {}, undefined,
      () => broker.client.call("direct.macCalendarOp", { ...account, mac: { op: "create", title: "New", start: soon(1), end: soon(1, "10:00:00.000") } }), () => "write"));
  };
  return { broker, cards, reads, written, create, work: known(work.id), personal: known(personal.id), conn, send, show, saved, answers: (next: typeof answer) => { answer = next; } };
}

it("knows a Mac event again after it was moved, and tells two that look the same apart", { timeout: 20_000 }, async t => {
  const f = await fixture(t), same = { summary: "Focus", start: soon(1), end: soon(1, "10:00:00.000"), change: true };
  f.answers(() => [row(1, { ...same, watchID: "a".repeat(64) }), row(2, { ...same, watchID: "b".repeat(64) }), row(3, { change: true, repeats: "series", series: "d".repeat(64) }), row(4)]);
  const [one, two, series, older] = (await f.show([f.work])).page.sources[0]?.events ?? [];
  assert.ok(one?.identity && two?.identity && one.identity !== two.identity);
  assert.deepEqual([series?.identity, older?.identity], [undefined, undefined], "one of a series, or what an older helper lists, has a name for its time alone");
  // Moving an event gives it another key, and so another ID.
  f.answers(() => [row(5, { ...same, start: soon(1, "09:30:00.000"), watchID: "a".repeat(64) })]);
  const [moved] = (await refreshCalendar(LOCAL_USER, { force: true })).sources[0]?.events ?? [];
  assert.equal(moved?.identity, one.identity);
  assert.notEqual(moved?.id, one.id);
});

it("shows an account after one signed click, and only on that page", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const { status, page } = await f.show([f.work]);
  assert.equal(status, 200);
  assert.deepEqual(page.sources.map(({ accountId, events, problem }) => [accountId, events.map(event => event.title), problem]), [[f.work.accountId, ["Meeting 1", "Meeting 2"], undefined]]);
  assert.deepEqual((await f.saved()).map(({ reach, category, purpose, accountReads }) => [reach, category, purpose, accountReads]), [["pages", "Calendar", "Read", undefined]]);
  assert.deepEqual(f.cards, [], "the click was the confirmation");
  assert.equal(f.reads.length, 1, "the other calendar was not read");
  assert.deepEqual(page.sources[0]?.events[0]?.ref, { key: "1".repeat(64), version: "f".repeat(64), start: soon(1) }, "the page says which event it means, and the vault still wants a click for each change");

  // The same account in a chat or a schedule still needs its own permission.
  const list = (task?: string) => {
    const mac = { op: "list", start: soon(0), end: soon(3) };
    const work = () => withProviderDispatch(() => {}, undefined, () => f.broker.client.call("direct.macCalendarOp", { ...f.work, mac }), () => "read", !!task);
    return task ? withScheduledDispatch(task + "." + "a".repeat(64), true, work) : work();
  };
  await assert.rejects(list());
  await assert.rejects(list("sch_1"));
  assert.equal(f.cards.length, 1, "a chat asks, and the page's choice did not answer for it");
  await list("page-calendar");
  await assert.rejects(list("page-other"), "a page without rules is an ordinary task name");
  await assert.rejects(list("page-inbox"), "Inbox takes no calendars");
});

it("never lets a page change anything, read another account or reach a model", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.work]);
  const asPage = (work: () => Promise<unknown>) => withScheduledDispatch("page-calendar." + "a".repeat(64), false, work);
  const call = (account: PageAccount, mac: object, effect: "read" | "write") => asPage(() => withProviderDispatch(() => {}, undefined,
    () => f.broker.client.call("direct.macCalendarOp", { ...account, mac }), () => effect));
  await assert.rejects(call(f.work, { op: "create", title: "New", start: soon(1), end: soon(2) }, "write"));
  await assert.rejects(call(f.personal, { op: "list", start: soon(0), end: soon(3) }, "read"));
  // Not even a model the person trusts with everything, which their scheduled tasks use without asking.
  await f.broker.vault.writeSecret("openai", "sk-fixture");
  t.mock.method(f.broker.broker["transactions"].grants.models, "complete", () => "trusted");
  t.mock.method(f.broker.broker["piModels"], "getModel", () => ({ id: "one", provider: "openai" }));
  const model = t.mock.method(f.broker.broker["piModels"], "completeSimple", async () => ({ role: "assistant", content: [], stopReason: "stop" }));
  const ask = () => f.broker.client.call("llm.completeSimple", { providerId: "openai", modelId: "one", context: { messages: [] }, options: {} });
  await assert.rejects(asPage(ask), new RegExp(PERSON_REQUIRED));
  assert.equal(model.mock.callCount(), 0);
  await withScheduledDispatch("sch_1." + "a".repeat(64), true, ask);
  assert.equal(model.mock.callCount(), 1);
  assert.deepEqual(f.cards, [], "a page fails quietly instead of asking");
});

it("hides an account, and withdrawing it in Settings deletes what was read", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.work, f.personal]);
  assert.equal((await f.saved()).length, 2);
  const { page } = await f.show([f.personal], false);
  assert.deepEqual(page.sources.map(source => source.accountId), [f.work.accountId]);
  const [left, ...others] = await f.saved();
  assert.equal(others.length, 0);
  assert.equal((await f.send("permissions/dispatch", { action: "revoke", permission: left }, "POST")).status, 200);
  assert.deepEqual(shownPages(user(LOCAL_USER)).calendar.sources, []);
  // A choice for chats is kept apart from both.
  await f.show([f.work]);
  assert.equal((await f.send("connections/mac-calendar", { readPolicy: "each" }, "PATCH")).status, 200);
  assert.deepEqual((await f.saved()).map(item => item.reach), ["pages"]);
});

it("keeps the last events when a look fails, and drops them when the permission is gone", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.work, f.personal]);
  f.answers(id => { if (id.startsWith("1")) throw new Error("connect ETIMEDOUT"); return [row(3)]; });
  const [work, personal] = (await refreshCalendar(LOCAL_USER, { force: true })).sources;
  assert.deepEqual([work?.problem, work?.events.length, personal?.problem, personal?.events.length], ["unreachable", 2, undefined, 1]);
  f.broker.broker["transactions"].grants.revoke();
  assert.deepEqual((await refreshCalendar(LOCAL_USER, { force: true })).sources.map(({ problem, events }) => [problem, events.length]), [["permission", 0], ["permission", 0]]);
});

it("looks again only when it is worth it", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.work]);
  await refreshCalendar(LOCAL_USER);
  assert.equal(f.reads.length, 1, "read a moment ago");
  await refreshCalendar(LOCAL_USER, {}, Date.now() + 60_000);
  await refreshCalendar(LOCAL_USER, { force: true });
  assert.equal(f.reads.length, 3);
  // One that fails is not asked again each time the person comes back to the window.
  f.answers(() => { throw new Error("connect ETIMEDOUT"); });
  await refreshCalendar(LOCAL_USER, { force: true });
  await refreshCalendar(LOCAL_USER);
  assert.equal(f.reads.length, 4);
  f.answers(() => [row(1)]);
  assert.equal((await refreshCalendar(LOCAL_USER, {}, Date.now() + 61_000)).sources[0]?.problem, undefined);
  assert.equal(f.reads.length, 5);
  f.conn.userDisabled = true;
  f.conn.state = "disabled";
  assert.equal((await refreshCalendar(LOCAL_USER, { force: true })).sources[0]?.problem, "off");
  assert.equal(f.reads.length, 5, "a connection that is off is not read");
  f.conn.userDisabled = false;
  f.conn.state = "ready";
  assert.equal((await refreshCalendar(LOCAL_USER)).sources[0]?.problem, undefined, "it is back as soon as it is on");
});

const until = async (ready: () => boolean) => { for (let turn = 0; turn < 500 && !ready(); turn++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(ready()); };
const titles = (sources: readonly CalendarSource[]) => sources.map(({ events }) => events.map(event => event.title));

it("saves and tells nothing when a look brings nothing new", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const { page: { revision, sources: [first] } } = await f.show([f.work]);
  assert.ok(revision && first?.checkedAt);
  const told: string[] = [];
  t.after(subscribe(LOCAL_USER, event => { if (event.type === "page") told.push(event.type); }));
  flush();
  const file = () => readFileSync(join(DATA_DIR, readdirSync(DATA_DIR).find(name => name.startsWith("state"))!));
  const before = file();
  await new Promise(resolve => setTimeout(resolve, 5));
  const same = await refreshCalendar(LOCAL_USER, {}, Date.now() + 60_000);
  assert.equal(f.reads.length, 2);
  assert.ok(same.sources[0]!.checkedAt! > first.checkedAt, "it still knows when it looked");
  flushIfDirty();
  assert.deepEqual([file().equals(before), told, same.revision], [true, [], revision]);
  // A window that has everything is told when, and one that has not gets the page.
  const ask = async (have?: number) => await (await f.send("pages/calendar/refresh", { seen: "start", have }, "POST")).json() as NothingNew | CalendarPage;
  assert.deepEqual(await ask(revision), { revision, looked: [{ ...f.work, checkedAt: same.sources[0]!.checkedAt }] });
  assert.deepEqual(titles((await ask(revision - 1) as CalendarPage).sources), [["Meeting 1", "Meeting 2"]]);
  f.answers(() => [row(1)]);
  const next = await refreshCalendar(LOCAL_USER, { force: true });
  flushIfDirty();
  assert.deepEqual([file().equals(before), told, next.revision > revision], [false, ["page"], true]);
});

it("looks again in a moment when the assistant changed something, as the page and only at what it shows", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.work]);
  f.answers(() => [row(1), row(2), row(3)]);
  for (const account of [f.work, f.personal, f.work]) await f.create(account);
  assert.deepEqual([f.written.length, f.cards.length, f.reads.length], [3, 3, 1]);
  await refreshCalendar(LOCAL_USER, {}, Date.now() + 60_000);
  assert.equal(f.reads.length, 1, "a look is on its way already");
  await until(() => titles(shownPages(user(LOCAL_USER)).calendar.sources)[0]?.length === 3);
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.deepEqual(f.reads, [f.reads[0], f.reads[0]], "two changes in a row need one look, and the calendar that isn't shown gets none");
  assert.equal(f.cards.length, 3, "the look asked nobody for anything");
  // Without the page's permission a change brings nothing in.
  f.broker.broker["transactions"].grants.revoke();
  await f.create(f.work);
  await until(() => shownPages(user(LOCAL_USER)).calendar.sources[0]?.problem === "permission");
  assert.equal(f.reads.length, 2);
});

it("drops a look that a change overtook", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.work]);
  const held: (() => void)[] = [];
  const hold = (...rows: object[]) => f.answers(() => new Promise(resolve => { held.push(() => resolve(rows)); }));
  hold(row(1));
  const look = refreshCalendar(LOCAL_USER, {}, Date.now() + 60_000);
  await until(() => held.length === 1);
  await f.create(f.work);
  f.answers(() => [row(1), row(2), row(3)]);
  held.pop()!();
  assert.deepEqual(titles((await look).sources), [["Meeting 1", "Meeting 2"]], "what it found was from before the change");
  await until(() => titles(shownPages(user(LOCAL_USER)).calendar.sources)[0]?.length === 3);
  // Someone who waits for the answer gets one that knows about the change.
  hold(row(1));
  const asked = refreshCalendar(LOCAL_USER, { force: true });
  await until(() => held.length === 1);
  await f.create(f.work);
  f.answers(() => [row(4)]);
  held.pop()!();
  assert.deepEqual(titles((await asked).sources), [["Meeting 4"]]);
  const reads = f.reads.length;
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(f.reads.length, reads, "that look was the one after the change");
});

it("forgets an account that was disconnected, and asks again for the one that replaces it", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.show([f.work, f.personal]);
  await removeDirectAccountAsync(LOCAL_USER, "mac-calendar", f.work.accountId);
  await syncDirectAccountsFromBroker();
  forgetDisconnected(LOCAL_USER);
  assert.deepEqual(shownPages(user(LOCAL_USER)).calendar.sources.map(source => source.accountId), [f.personal.accountId]);
  assert.equal((await f.show([f.work])).status, 400);
  assert.equal((await f.show([{ ...f.personal, connectedAt: 1 }])).status, 400, "an older enrollment of the same account");
});

it("writes a whole-day event by its last day, and gives one without a name a name", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.answers(() => [row(1, { summary: "Trip", start: soon(1, ""), end: soon(4, "") }), row(2, { summary: "Holiday", start: soon(2, ""), end: soon(3, "") })]);
  const { page } = await f.show([f.work]);
  assert.deepEqual(page.sources[0]?.events.map(({ title, start, end }) => [title, start, end]), [["Trip", soon(1, ""), soon(3, "")], ["Holiday", soon(2, ""), undefined]]);
});

// Rows as the Google Calendar and Microsoft Graph references print them.
it("reads Google calendars the person has switched on", async () => {
  const calls: { slug: string; args: Record<string, unknown> }[] = [];
  const read: HostedRead = async list => {
    calls.push(...list);
    return list.map(({ slug, args }) => slug === "GOOGLECALENDAR_LIST_CALENDARS"
      ? { kind: "calendar#calendarList", items: [{ id: "me@example.test", primary: true, selected: true }, { id: "family@group.calendar.example", selected: true }, { id: "hidden@group.calendar.example" }] }
      : args.calendarId === "primary" ? { items: [
        { id: "a", status: "confirmed", summary: "Dentist", location: "Rua A", start: { dateTime: "2026-12-28T10:00:00-03:00", timeZone: "America/Sao_Paulo" }, end: { dateTime: "2026-12-28T11:00:00-03:00" } },
        { id: "b", status: "cancelled", start: { date: "2026-12-29" }, end: { date: "2026-12-30" } },
      ] } : { items: [{ id: "c", status: "confirmed", summary: "Trip", start: { date: "2026-12-29" }, end: { date: "2027-01-02" } }], nextPageToken: "more" });
  };
  const { rows, partial } = await hostedCalendar("google-calendar", read, new Date("2026-12-01T00:00:00Z"), new Date("2027-01-31T00:00:00Z"));
  assert.deepEqual(rows.map(({ uid, title, start, end }) => [uid, title, start, end]), [
    ["a", "Dentist", "2026-12-28T13:00:00.000Z", "2026-12-28T14:00:00.000Z"], ["c", "Trip", "2026-12-29", "2027-01-02"]]);
  assert.equal(partial, true);
  assert.deepEqual(calls.slice(1).map(({ args }) => [args.calendarId, args.singleEvents, args.timeMin]), [["primary", true, "2026-12-01T00:00:00.000Z"], ["family@group.calendar.example", true, "2026-12-01T00:00:00.000Z"]]);
  await assert.rejects(hostedCalendar("google-calendar", async list => list.map(() => ({ message: "stored elsewhere" })), new Date(), new Date()), /completely/);
});

it("reads Outlook occurrences in universal time and whole days as days", async () => {
  const value = [
    { id: "1", subject: "Review", isAllDay: false, isCancelled: false, start: { dateTime: "2026-12-28T13:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-12-28T13:30:00.0000000", timeZone: "UTC" }, location: { displayName: "Room 2" } },
    { id: "2", subject: "Off", isAllDay: true, isCancelled: false, start: { dateTime: "2026-12-29T00:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-12-30T00:00:00.0000000", timeZone: "UTC" } },
    { id: "3", subject: "Canceled: old", isAllDay: false, isCancelled: true, start: { dateTime: "2026-12-29T09:00:00.0000000", timeZone: "UTC" } },
  ];
  let asked: Record<string, unknown> = {};
  const { rows } = await hostedCalendar("outlook", async ([call]) => { asked = call!.args; return [{ value }]; }, new Date("2026-12-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z"));
  assert.deepEqual(rows.map(({ title, start, end, place }) => [title, start, end, place]), [
    ["Review", "2026-12-28T13:00:00.000Z", "2026-12-28T13:30:00.000Z", "Room 2"], ["Off", "2026-12-29", "2026-12-30", ""]]);
  assert.equal(asked.expand_recurring_events, true);
  assert.equal(asked.filter, "start/dateTime lt '2027-01-01T00:00:00Z' and end/dateTime gt '2026-12-01T00:00:00Z'");
});

it("shows an event once when two accounts bring it, and notices the same calendar twice", () => {
  const events = [1, 2, 3, 4, 5].map(n => ({ id: "a" + n, title: "Meeting " + n, start: soon(n), end: soon(n, "10:00:00.000") }));
  const mac: CalendarSource = { app: "mac-calendar", accountId: "one", events };
  // The same instants, written with an offset.
  const google: CalendarSource = { app: "google-calendar", accountId: "two", events: events.map(event => ({ ...event, id: "g" + event.id, start: event.start.replace(".000Z", "+00:00"), end: event.end.replace(".000Z", "+00:00") })) };
  assert.equal(pageEvents([mac, google]).length, 5);
  assert.deepEqual(sameCalendarTwice([mac, google])?.map(source => source.app), ["mac-calendar", "google-calendar"]);
  assert.equal(sameCalendarTwice([mac, { ...google, events: google.events.slice(0, 3) }]), undefined, "a few shared meetings are normal");
  assert.equal(pageEvents([{ ...mac, problem: "off" }]).length, 0);
});
