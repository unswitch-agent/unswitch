// CalDAV and Composio accounts on the Calendar page, and the note behind Tasks, through the real broker and file helper.
import assert from "node:assert/strict";
import { it } from "node:test";
import { getBrokerClient, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { calDavRange } from "../server/connectors/direct/caldav-page.ts";
import { connectDirectAccount, removeDirectAccountAsync } from "../server/connectors/direct/index.ts";
import { listDirectSecrets } from "../server/connectors/direct/store.ts";
import { digest } from "../server/broker/read-scopes.ts";
import { chooseTasksNote, moveTasksToNote, newTask, setTask, tasksPage } from "../server/pages/tasks.ts";
import { createNoteAsync, readNoteAsync, writeNoteAsync } from "../server/notes/store.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { readTile, saveTile } from "../server/tiles/store.ts";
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

it("keeps tasks in the to-do note", { timeout: 30_000, skip: process.platform === "win32" ? "Requires OS file-worker sandbox (macOS Seatbelt or Linux bwrap)" : false }, async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker();
  const sandbox = await import("../server/files/sandbox/index.ts");
  sandbox._setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "active" });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  const first = await tasksPage(LOCAL_USER);
  assert.deepEqual([first.provider, first.note?.path, first.items.length], ["builtin", "To-Do.md", 2]);
  const added = await newTask(LOCAL_USER, { title: "Water the plants" });
  assert.equal(added.items[0]?.title, "Water the plants");
  assert.equal(added.added, added.items[0]?.id);
  const [task] = added.items;
  // Someone edits the note between the page being read and the tick.
  const note = await readNoteAsync(LOCAL_USER, "To-Do.md");
  await writeNoteAsync(LOCAL_USER, "To-Do.md", note.content.replace("# To-Do", "# To-Do\n\nNotes to self"));
  const ticked = await setTask(LOCAL_USER, task!.id, "done");
  assert.equal(ticked.items[0]?.status, "done");
  const after = await readNoteAsync(LOCAL_USER, "To-Do.md");
  assert.match(after.content, /Notes to self[\s\S]*- \[x\] Water the plants/);
  await assert.rejects(setTask(LOCAL_USER, "0".repeat(24), "done"), /no longer in your note/);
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
