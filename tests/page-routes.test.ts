// CalDAV and Composio accounts on the Calendar page, and the note behind Tasks, through the real broker and file helper.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { getBrokerClient, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { calDavRange } from "../server/connectors/direct/caldav-page.ts";
import { connectDirectAccount, removeDirectAccountAsync } from "../server/connectors/direct/index.ts";
import { listDirectSecrets } from "../server/connectors/direct/store.ts";
import { digest } from "../server/broker/read-scopes.ts";
import { refreshCalendar } from "../server/pages/calendar.ts";
import { refreshInbox } from "../server/pages/inbox.ts";
import { noticeChange } from "../server/pages/noticed-changes.ts";
import { calendarShelf, inboxShelf, showAccounts, shownPages } from "../server/pages/shown-accounts.ts";
import { changeTask, chooseTasksNote, deleteTask, moveTasksToNote, newTask, putTaskBack, setTask, tasksPage } from "../server/pages/tasks.ts";
import { pageRoutes } from "../server/routes/pages.ts";
import { createNoteAsync, deleteNoteEntryAsync, readNoteAsync, writeNoteAsync } from "../server/notes/store.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { readTile, saveTile } from "../server/tiles/store.ts";
import type { TasksPage } from "../shared/pages.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const task = "page-calendar." + "a".repeat(64);
const prop = (contents: string) => `<d:propstat><d:prop>${contents}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
const row = (path: string, contents: string) => `<d:response><d:href>${path}</d:href>${prop(contents)}</d:response>`;
const multi = (...rows: string[]) => new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows.join("")}</d:multistatus>`,
  { status: 207, headers: { "content-type": "application/xml" } });
const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", "BEGIN:VEVENT", "UID:weekly", "SUMMARY:Review", "DTSTAMP:20261201T090000Z",
  "DTSTART:20261201T090000Z", "DTEND:20261201T100000Z", "RRULE:FREQ=WEEKLY", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

it("reads a CalDAV account for the page with the page's permission alone", { timeout: 20_000 }, async t => {
  resetUser(LOCAL_USER);
  const asked: string[] = [], methods: string[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => { asked.push(p.category); return "deny"; } });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  broker.setProviderFetch(async (_url, init) => {
    methods.push(String(init?.method));
    if (init?.method === "REPORT") return multi(row("/calendars/main/weekly.ics", `<d:getetag>"1"</d:getetag><c:calendar-data>${ics}</c:calendar-data>`));
    const body = String(init?.body);
    if (body.includes("current-user-principal")) return multi(row("/dav/", "<d:current-user-principal><d:href>/people/me/</d:href></d:current-user-principal>"));
    if (body.includes("calendar-home-set")) return multi(row("/people/me/", "<c:calendar-home-set><d:href>/calendars/</d:href></c:calendar-home-set>"));
    return multi(row("/calendars/main/", `<d:displayname>Main</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>`));
  });
  await connectDirectAccount(LOCAL_USER, "caldav-calendar", { caldavUrl: "https://calendar.example.test/dav/", email: "me@example.test", password: "fixture-password" });
  const [secret] = listDirectSecrets("caldav-calendar");
  assert.ok(secret);
  t.after(() => removeDirectAccountAsync(LOCAL_USER, "caldav-calendar", secret.id).catch(() => {}));
  methods.length = 0;
  const look = () => {
    const { authorize, read } = calDavRange("caldav-calendar", secret, new Date("2026-12-20T00:00:00Z"), new Date("2027-01-10T00:00:00Z"));
    return withScheduledDispatch(task, true, () => withProviderDispatch(() => {}, undefined, read, authorize, true));
  };
  await assert.rejects(look());
  assert.deepEqual(methods, [], "nothing leaves before the person shows the account");
  const { grants } = broker.broker["transactions"];
  const change = grants.pageSettings("calendar", { show: true, accounts: [{ app: "caldav-calendar", accountId: secret.id, connectedAt: secret.connectedAt }] }, () => true);
  assert.ok(change);
  change();
  assert.deepEqual((await look()).rows.map(({ title, start }) => [title, start]), [["Review", "2026-12-22T09:00:00.000Z"], ["Review", "2026-12-29T09:00:00.000Z"], ["Review", "2027-01-05T09:00:00.000Z"]]);
  assert.deepEqual([...new Set(methods)].sort(), ["PROPFIND", "REPORT"]);
  assert.deepEqual(asked, []);
});

it("keeps an Outlook choice for the calendar away from its mail", { timeout: 20_000 }, async t => {
  const broker = startTestBroker({ reviewPermissionForTest: async () => { throw new Error("A page must not ask."); } });
  t.after(broker.close);
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  t.after(() => broker.vault.writeBlob("composio:oauth", undefined));
  const sent: string[] = [];
  const composio = broker.broker["composio"];
  t.mock.method(composio, "composioCallTool", async (_name: string, args: { tools: { tool_slug: string }[] }) => { sent.push(...args.tools.map(item => item.tool_slug)); return { text: "", structured: {} }; });
  const { grants } = broker.broker["transactions"];
  grants.revoke();
  const account = "ca_outlook_primary";
  grants.pageSettings("calendar", { show: true, accounts: [{ app: "outlook", accountId: account }] }, () => true)?.();
  const ask = (slug: string, id = account, args: object = {}) => withScheduledDispatch(task, true, () => getBrokerClient().call("composio.callTool", {
    name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { sync_response_to_workbench: false, tools: [{ tool_slug: slug, arguments: args, account: id }] },
  }));
  await ask("OUTLOOK_LIST_EVENTS");
  await assert.rejects(ask("OUTLOOK_LIST_MESSAGES"));
  await assert.rejects(ask("OUTLOOK_LIST_EVENTS", "ca_outlook_other"));
  await assert.rejects(ask("OUTLOOK_LIST_EVENTS", account, { user_id: "someone@example.test" }), "another person's calendar");
  await assert.rejects(ask("OUTLOOK_DELETE_EVENT", account, { event_id: "1" }));
  assert.deepEqual(sent, ["OUTLOOK_LIST_EVENTS"]);
  const saved = async () => (await broker.client.call<{ saved: { reach?: string; account?: string }[] }>("permissions.list")).saved.map(item => [item.reach, item.account]);
  const row = ["pages", `outlook · #${digest(account).slice(0, 10)} · me`];
  assert.deepEqual(await saved(), [row]);
  grants.revoke("Composio", { keepPages: true });
  assert.deepEqual(await saved(), [row], "a check of the connections keeps it");
  await ask("OUTLOOK_LIST_EVENTS");
  grants.revoke("Composio");
  assert.deepEqual(await saved(), [], "signing out does not");
  await assert.rejects(ask("OUTLOOK_LIST_EVENTS"));
});

const hostedTools = [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object", properties: { tools: { type: "array", items: { type: "object", properties: { tool_slug: { type: "string" }, arguments: { type: "object" }, account: { type: "string" } } } } } } }];
it("asks hosted accounts seldom, not at all away from their page and Start, and once after a change", { timeout: 30_000 }, async t => {
  resetUser(LOCAL_USER);
  const asked: string[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => { asked.push(p.category); return "once"; } });
  t.after(() => { broker.vault.writeBlob("composio:oauth", undefined); broker.close(); resetUser(LOCAL_USER); });
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  broker.client.onAnswer(noticeChange);
  const sent: [slug: string, account: string][] = [];
  let failing = "";
  const { grants } = broker.broker["transactions"], composio = broker.broker["composio"];
  t.mock.method(composio, "composioListTools", async () => hostedTools);
  t.mock.method(composio, "composioCallTool", async (_name: string, args: { tools: { tool_slug: string; account: string }[] }) => {
    sent.push(...args.tools.map(({ tool_slug, account }): [string, string] => [tool_slug, account]));
    const data = (slug: string) => slug === "GOOGLECALENDAR_LIST_CALENDARS" ? { items: ["me@example.test", "team@group.calendar.example", "off@group.calendar.example"].map((id, index) => ({ id, primary: !index, selected: index < 2 })) }
      : slug === "GOOGLECALENDAR_EVENTS_LIST" ? { items: [] } : slug === "OUTLOOK_LIST_EVENTS" || slug === "OUTLOOK_LIST_MESSAGES" ? { value: [] } : { messages: [] };
    return { text: "", structured: { results: args.tools.map(({ tool_slug }, index) => ({ index, tool_slug, response: tool_slug === failing ? { successful: false, error: "No such message" } : { successful: true, data: data(tool_slug) } })) } };
  });
  grants.revoke();
  const accounts = { gmail: "ca_gmail_primary", "google-calendar": "ca_calendar_primary", outlook: "ca_outlook_primary" };
  for (const conn of user(LOCAL_USER).connections) for (const [app, id] of Object.entries(accounts)) if (conn.app === app)
    Object.assign(conn, { state: "ready", connector: "composio", access: "ask", accounts: [{ id, composioId: id, label: app + "@example.test", status: "active", connectedAt: 1 }, { id: id + "_2", composioId: id + "_2", label: "other@example.test", status: "active", connectedAt: 1 }] });
  const gmail = { app: "gmail", accountId: accounts.gmail } as const, google = { app: "google-calendar", accountId: accounts["google-calendar"] } as const, outlook = { app: "outlook", accountId: accounts.outlook } as const;
  grants.pageSettings("inbox", { show: true, accounts: [gmail, outlook] }, () => true)?.();
  grants.pageSettings("calendar", { show: true, accounts: [google, outlook] }, () => true)?.();
  showAccounts(inboxShelf, LOCAL_USER, [gmail, outlook], true);
  showAccounts(calendarShelf, LOCAL_USER, [google, outlook], true);
  const begun = Date.now(), at = (minutes: number) => begun + minutes * 60_000;
  const look = async (seen: "page" | "start" | "elsewhere", minutes: number) => { sent.length = 0; await Promise.all([refreshInbox(LOCAL_USER, { seen }, at(minutes)), refreshCalendar(LOCAL_USER, { seen }, at(minutes))]); return sent.length; };
  assert.equal(await look("elsewhere", 0), 0, "not even the first time");
  // One request for each mailbox and for Outlook's calendar. Google wants its list first, and then each calendar.
  assert.equal(await look("start", 0), 3 + 1 + 2);
  assert.deepEqual(sent.map(([slug]) => slug).sort(), ["GMAIL_FETCH_EMAILS", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_LIST_CALENDARS", "OUTLOOK_LIST_EVENTS", "OUTLOOK_LIST_MESSAGES"]);
  assert.deepEqual([...shownPages(user(LOCAL_USER)).inbox.sources, ...shownPages(user(LOCAL_USER)).calendar.sources].map(source => source.problem), [undefined, undefined, undefined, undefined]);
  for (const [seen, minutes, requests] of [["page", 4, 0], ["start", 14, 0], ["elsewhere", 60, 0], ["page", 5, 6], ["start", 19, 0], ["start", 20, 6]] as const) assert.equal(await look(seen, minutes), requests, `${seen}, minute ${minutes}`);
  // Now the assistant changes something in some of them.
  sent.length = 0;
  const event = { calendar_id: "primary", summary: "Offsite", start_datetime: "2026-12-28T10:00:00Z", end_datetime: "2026-12-28T11:00:00Z" };
  const run = (...tools: [slug: string, account: string][]) => withProviderDispatch(() => {}, undefined, () => getBrokerClient().call("composio.callTool", { name: "COMPOSIO_MULTI_EXECUTE_TOOL",
    args: { sync_response_to_workbench: false, tools: tools.map(([tool_slug, account]) => ({ tool_slug, arguments: tool_slug.startsWith("GOOGLE") ? event : { user_id: "me", message_id: "msg_fixture_0001", ...(tool_slug === failing ? { is_read: true } : {}) }, account })) } }));
  await run(["GMAIL_MOVE_TO_TRASH", accounts.gmail]);
  await run(["GMAIL_ADD_LABEL_TO_EMAIL", accounts.gmail], ["GMAIL_MOVE_TO_TRASH", accounts.gmail + "_2"], ["GMAIL_FETCH_EMAILS", accounts.gmail]);
  await run(["GOOGLECALENDAR_CREATE_EVENT", accounts["google-calendar"]]);
  failing = "OUTLOOK_UPDATE_EMAIL";
  await run(["OUTLOOK_UPDATE_EMAIL", accounts.outlook]);
  assert.equal(refreshInbox.changes(LOCAL_USER, outlook), 0, "a step that failed changed nothing");
  sent.length = 0;
  asked.length = 0;
  await new Promise(resolve => setTimeout(resolve, 2_600));
  assert.deepEqual(sent.map(String).sort(), [["GMAIL_FETCH_EMAILS", accounts.gmail], ...["EVENTS_LIST", "EVENTS_LIST", "LIST_CALENDARS"].map(name => ["GOOGLECALENDAR_" + name, accounts["google-calendar"]])].map(String), "one look at each account that changed, and at no other");
  assert.deepEqual(asked, []);
  // The next change follows soon after. That look costs a request too, so it waits a little. A listener that fails doesn't undo it.
  const warned = t.mock.method(console, "warn", () => {}), stop = broker.client.onAnswer(() => { throw new Error("A broken page"); });
  await run(["GMAIL_MOVE_TO_TRASH", accounts.gmail]);
  stop();
  assert.equal(warned.mock.callCount(), 1);
  sent.length = 0;
  await new Promise(resolve => setTimeout(resolve, 2_600));
  assert.deepEqual(sent, []);
  // A message with files goes out by transfer. Only its last step sends it.
  const before = refreshInbox.changes(LOCAL_USER, outlook), counts = [];
  noticeChange("composio.transferBegin", { plan: outlook }, "transfer-1");
  for (const action of ["upload", "deliver", "deliver"]) { noticeChange("composio.transferStep", { id: "transfer-1", action }, {}); counts.push(refreshInbox.changes(LOCAL_USER, outlook) - before); }
  assert.deepEqual(counts, [0, 1, 1]);
});

describe("tasks in a note", { timeout: 60_000, skip: process.platform === "win32" ? "Requires OS file-worker sandbox (macOS Seatbelt or Linux bwrap)" : false }, () => {
  let broker: ReturnType<typeof startTestBroker>;
  before(async () => {
    resetUser(LOCAL_USER);
    broker = startTestBroker();
    const sandbox = await import("../server/files/sandbox/index.ts");
    sandbox._setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "active" });
  });
  after(() => { broker.close(); resetUser(LOCAL_USER); });
  /** A task as a page shows it, with the note it is in. */
  const shown = ({ note, items }: TasksPage, title: string, nth = 0) => {
    const item = items.filter(row => row.title === title)[nth];
    assert.ok(note && item, title);
    const { path, folder, version } = note;
    return { id: item.id, note: { path, folder, version } };
  };
  const textOf = async (path: string) => (await readNoteAsync(LOCAL_USER, path)).content;

  it("keeps tasks in the to-do note", async () => {
    const first = await tasksPage(LOCAL_USER);
    assert.deepEqual([first.provider, first.note?.path, first.items.length], ["builtin", "To-Do.md", 2]);
    const added = await newTask(LOCAL_USER, { title: "Water the plants" });
    assert.equal(added.items[0]?.title, "Water the plants");
    assert.deepEqual(added.task, shown(added, "Water the plants"));
    // Someone edits the note between the page being read and the tick.
    const note = await readNoteAsync(LOCAL_USER, "To-Do.md");
    await writeNoteAsync(LOCAL_USER, "To-Do.md", note.content.replace("# To-Do", "# To-Do\n\nNotes to self"));
    const ticked = await setTask(LOCAL_USER, shown(added, "Water the plants"), "done");
    assert.equal(ticked.items[0]?.status, "done");
    const after = await readNoteAsync(LOCAL_USER, "To-Do.md");
    assert.match(after.content, /Notes to self[\s\S]*- \[x\] Water the plants/);
    await assert.rejects(setTask(LOCAL_USER, { ...shown(added, "Water the plants"), id: "0".repeat(24) }, "done"), /no longer in your note/);
    await createNoteAsync(LOCAL_USER, "Home.md", "- [ ] Fix the door\n");
    await assert.rejects(createNoteAsync(LOCAL_USER, "Home.md", "Other"), /already exists/);
    assert.deepEqual((await chooseTasksNote(LOCAL_USER, "Home.md")).items.map(item => item.title), ["Fix the door"]);
    await assert.rejects(chooseTasksNote(LOCAL_USER, "../outside.md"));
    // Tasks typed while the note was away move into it, in the same order. One it has already is only taken off the page.
    saveTile(LOCAL_USER, "tile_tasks", { by: "person", content: { type: "tasks", items: [
      { id: "1", title: "Call Maya", status: "doing", due: "2026-12-24T09:00:00Z", who: "Alex", group: "Work" }, { id: "2", title: "fix the door", status: "todo" }, { id: "3", title: "Pay rent", status: "done" },
    ] } });
    const moved = await moveTasksToNote(LOCAL_USER);
    assert.deepEqual(moved.items.map(({ title, status, due }) => [title, status, due]), [["Call Maya (Alex, Work)", "doing", "2026-12-24"], ["Pay rent", "done", undefined], ["Fix the door", "todo", undefined]]);
    assert.deepEqual(readTile(user(LOCAL_USER), "tile_tasks").content, { type: "tasks", items: [] });
    assert.deepEqual((await moveTasksToNote(LOCAL_USER)).items.length, 3, "pressing twice adds nothing");
  });

  it("changes a task, and takes that back, only in the note it came from", async () => {
    const home = "- [ ] Call Ana\n- [ ] Paint\n", office = "- [ ] Call Ana\n- [ ] Report\n";
    await createNoteAsync(LOCAL_USER, "House.md", home);
    await createNoteAsync(LOCAL_USER, "Office.md", office);
    const page = await chooseTasksNote(LOCAL_USER, "House.md");
    // Another window chose a different note, with a task of the same words.
    await chooseTasksNote(LOCAL_USER, "Office.md");
    const ticked = await setTask(LOCAL_USER, shown(page, "Call Ana"), "done");
    assert.deepEqual([await textOf("House.md"), await textOf("Office.md")], [home.replace("[ ] Call", "[x] Call"), office]);
    assert.equal(ticked.note?.path, "Office.md", "the window then shows the note that is chosen");
    await setTask(LOCAL_USER, ticked.task, "todo");
    assert.equal(await textOf("House.md"), home);
    const later = await changeTask(LOCAL_USER, shown(page, "Paint"), { title: "Paint the door", due: "2026-12-31" });
    assert.equal(await textOf("House.md"), home.replace("Paint", "Paint the door 📅 2026-12-31"));
    await changeTask(LOCAL_USER, later.task, { title: "Paint", due: null });
    assert.equal(await textOf("House.md"), home);
    const { removed } = await deleteTask(LOCAL_USER, shown(page, "Call Ana"));
    assert.equal(await textOf("House.md"), "- [ ] Paint\n");
    assert.ok(removed);
    await putTaskBack(LOCAL_USER, removed.note, removed);
    const added = await newTask(LOCAL_USER, { title: "Pack" });
    assert.deepEqual([await textOf("House.md"), await textOf("Office.md")], [home, "- [ ] Pack\n" + office], "a new one goes to the note that is chosen");
    await chooseTasksNote(LOCAL_USER, "House.md");
    assert.ok(added.task);
    await deleteTask(LOCAL_USER, added.task);
    assert.deepEqual([await textOf("House.md"), await textOf("Office.md")], [home, office]);
  });

  it("refuses a change when the note can't tell which task is meant any more", async () => {
    const week = "## Monday\n- [ ] Run\n## Tuesday\n- [ ] Run\n## Friday\n- [ ] Run\n- [ ] Swim\n";
    await createNoteAsync(LOCAL_USER, "Week.md", week);
    const page = await chooseTasksNote(LOCAL_USER, "Week.md");
    const [monday, tuesday, friday] = [0, 1, 2].map(nth => shown(page, "Run", nth)), swim = shown(page, "Swim");
    // Words around them and other ticks leave the list as it was.
    await setTask(LOCAL_USER, monday!, "done");
    await writeNoteAsync(LOCAL_USER, "Week.md", "Plan\n\n" + await textOf("Week.md"));
    await setTask(LOCAL_USER, tuesday!, "done");
    assert.equal(await textOf("Week.md"), "Plan\n\n" + week.replaceAll(/(Monday|Tuesday)\n- \[ \]/g, "$1\n- [x]"));
    const { removed } = await deleteTask(LOCAL_USER, friday!);
    // Someone takes out Monday. What was the second is the first now.
    const left = "## Tuesday\n- [x] Run\n## Saturday\n- [ ] Run\n- [ ] Swim\n";
    await writeNoteAsync(LOCAL_USER, "Week.md", left);
    for (const work of [() => setTask(LOCAL_USER, tuesday!, "todo"), () => changeTask(LOCAL_USER, monday!, { due: "2026-12-31" }), () => deleteTask(LOCAL_USER, tuesday!)]) await assert.rejects(work, /no longer in your note/);
    assert.equal(await textOf("Week.md"), left);
    await setTask(LOCAL_USER, swim, "done");
    assert.ok(removed);
    await putTaskBack(LOCAL_USER, removed.note, removed);
    assert.equal(await textOf("Week.md"), left.replace("- [ ] Swim", "- [ ] Run\n- [x] Swim"), "its place is found by the one that is clear");
  });

  it("never changes a note of the same name in another folder, or one that is gone", async () => {
    await createNoteAsync(LOCAL_USER, "Garden.md", "- [ ] Call Ana\n");
    const page = await chooseTasksNote(LOCAL_USER, "Garden.md"), ana = shown(page, "Call Ana");
    const { removed } = await deleteTask(LOCAL_USER, ana);
    assert.ok(removed);
    const elsewhere = { ...removed.note, folder: "0".repeat(24) };
    await assert.rejects(putTaskBack(LOCAL_USER, elsewhere, removed), /no longer in your note/);
    assert.equal(await textOf("Garden.md"), "");
    await deleteNoteEntryAsync(LOCAL_USER, "Garden.md");
    await assert.rejects(putTaskBack(LOCAL_USER, removed.note, removed), /no longer in your note/);
    await assert.rejects(textOf("Garden.md"), "it doesn't come back");
    // A change that doesn't say which note it is for does nothing.
    const ask = (path: string, method: string, body: object) => pageRoutes.request("/pages/tasks" + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    for (const [path, method, body] of [[`/${ana.id}`, "PATCH", { status: "done" }], [`/${ana.id}`, "PATCH", { due: null, note: { path: "Garden.md" } }], [`/${ana.id}`, "DELETE", {}], ["/restore", "POST", { line: "- [ ] Call Ana", below: 0 }]] as const)
      assert.equal((await ask(path, method, body)).status, 400, `${method} ${path}`);
  });
});
