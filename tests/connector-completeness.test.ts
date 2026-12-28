import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import ICAL from "ical.js";
import type { ImapFlow } from "imapflow";
import { BrokerComposio } from "../server/broker/composio.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { fileTransfer } from "../server/connectors/composio/files.ts";
import type { callComposioTool } from "../server/connectors/composio/client.ts";
import { editCalendarResource, editCalendarSeries } from "../server/connectors/direct/calendar-edit.ts";
import { downloadMailPart } from "../server/broker/direct-mail-transport.ts";
import { RunSession } from "../server/engine/session.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { chatFile, readChatFile, storeChatFile, FileQuotaError } from "../server/store/chat-files.ts";
import type { Artifact, Chat } from "../shared/types.ts";

const event = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:series", "SUMMARY:Original",
  "DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "RRULE:FREQ=WEEKLY;COUNT=5",
  "ORGANIZER:mailto:calendar@example.test", "ATTENDEE:mailto:alice@example.test", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "DESCRIPTION:Reminder",
  "END:VALARM", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

it("edits one occurrence including the expanded first occurrence, and preserves the series, alarm and attendees", () => {
  for (const instance of ["2026-11-09T09:00:00Z", undefined]) {
    const result = editCalendarResource(event, "series", instance, { title: "Revised", start: "2026-11-03T14:00:00Z" }, "2026-11-02T09:00:00Z");
    const items = new ICAL.Component(ICAL.parse(result)).getAllSubcomponents("vevent");
    assert.equal(items.length, 2);
    const [series, override] = items.map(c => new ICAL.Event(c));
    assert.equal(series.summary, "Original");
    assert.ok(series.isRecurring());
    assert.equal(override.summary, "Revised");
    assert.equal(override.recurrenceId.toString(), instance ?? "2026-11-02T09:00:00Z");
    assert.equal(override.endDate.toString(), "2026-11-03T15:00:00Z");
    assert.equal(override.component.getAllSubcomponents("valarm").length, 1);
    assert.equal(override.attendees.length, 1);
    const changed = editCalendarResource(result, "series", override.recurrenceId.toString(), { location: "Other room" });
    assert.equal(new ICAL.Component(ICAL.parse(changed)).getAllSubcomponents("vevent").length, 2);
  }
  const series = new ICAL.Component(ICAL.parse(editCalendarResource(event, "series", undefined, { title: "All weeks" })));
  assert.equal(series.getAllSubcomponents("vevent").length, 1);
  assert.equal(series.getFirstSubcomponent("vevent")!.getFirstPropertyValue("summary"), "All weeks");
});

/** Some servers name a time zone without defining it, and some events have none. */
const zoneless = (tzid: string | undefined, ...lines: string[]) => {
  const zone = tzid ? ";TZID=" + tzid : "";
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:series", "SUMMARY:Original",
    `DTSTART${zone}:20261102T100000`, `DTEND${zone}:20261102T110000`, ...lines, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
};
/** The start and end as another app reads them: a moment, or a clock time with the name of its zone. */
const timesOf = (ics: string) => new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent").map(component =>
  ["recurrence-id", "dtstart", "dtend"].flatMap(name => {
    const property = component.getFirstProperty(name), zone = property?.getParameter("tzid");
    return property ? [[property.getFirstValue(), zone].filter(Boolean).join(" ")] : [];
  }));

it("saves a new time as the right moment when the file doesn't define its time zone", () => {
  const edit = (ics: string, changes: { start?: string; end?: string }) => new ICAL.Event(new ICAL.Component(ICAL.parse(editCalendarResource(ics, "series", undefined, changes))).getFirstSubcomponent("vevent")!);
  const times = (item: ICAL.Event) => [item.startDate.toString(), item.endDate.toString()];
  const start = "2026-11-02T16:00:00Z", end = "2026-11-02T17:30:00Z";
  for (const zone of ["Europe/Berlin", "FLE Standard Time", undefined]) {
    assert.deepEqual(times(edit(zoneless(zone), { start })), [start, "2026-11-02T17:00:00Z"], "it keeps its length");
    const both = editCalendarResource(zoneless(zone), "series", undefined, { start, end });
    assert.deepEqual(timesOf(both), [[start, end]]);
  }
  // Ten o'clock in Berlin is nine in UTC.
  assert.deepEqual(times(edit(zoneless("Europe/Berlin"), { end: "2026-11-02T09:30:00Z" })), ["2026-11-02T09:00:00Z", "2026-11-02T09:30:00Z"]);
  assert.throws(() => edit(zoneless("Europe/Berlin"), { end: "2026-11-02T08:30:00Z" }), /end must follow/);
  for (const zone of ["FLE Standard Time", undefined]) assert.throws(() => edit(zoneless(zone), { end }), /both the start and the end/);
});

it("changes a repeating event without its time zone only where the times stay as they are", () => {
  const weekly = zoneless("Europe/Berlin", "RRULE:FREQ=WEEKLY;COUNT=5"), berlin = (time: string) => time + " Europe/Berlin";
  const own = ["2026-11-02T10:00:00", "2026-11-02T11:00:00"].map(berlin);
  assert.deepEqual(timesOf(editCalendarResource(weekly, "series", undefined, { title: "All weeks" })), [own]);
  const listed = "2026-11-09T10:00:00 (Europe/Berlin)";
  const one = editCalendarResource(weekly, "series", listed, { title: "This week" });
  assert.deepEqual(timesOf(one), [own, ["2026-11-09T10:00:00", "2026-11-09T10:00:00", "2026-11-09T11:00:00"].map(berlin)]);
  assert.deepEqual(timesOf(editCalendarResource(one, "series", listed, { title: "Again" })), timesOf(one));
  for (const [occurrence, changes] of [[undefined, { start: "2026-11-02T16:00:00Z" }], [listed, { start: "2026-11-09T16:00:00Z" }], [listed, { end: "2026-11-09T16:00:00Z" }], ["2026-11-09T09:00:00Z", { title: "This week" }]] as const) {
    assert.throws(() => editCalendarResource(weekly, "series", occurrence, changes), /in its own calendar/);
  }
  assert.throws(() => editCalendarSeries(weekly, "series", "2026-11-09T10:00:00", { start: "2026-11-09T16:00:00Z" }), /in its own calendar/);
  assert.throws(() => editCalendarResource(weekly, "series", listed.replace("Berlin", "Lisbon"), { title: "This week" }), /timezone changed/);
});

it("preserves later instances when editing the first event of a this-and-future range", () => {
  const override = [
    "BEGIN:VEVENT", "UID:series", "RECURRENCE-ID;RANGE=THISANDFUTURE:20261109T090000Z",
    "DTSTART:20261109T120000Z", "DTEND:20261109T130000Z", "SUMMARY:Lunch", "END:VEVENT",
    "BEGIN:VEVENT", "UID:series", "RECURRENCE-ID:20261116T090000Z", "DTSTART:20261116T160000Z",
    "DTEND:20261116T170000Z", "SUMMARY:Afternoon", "END:VEVENT",
  ].join("\r\n");
  const calendar = editCalendarResource(event.replace("END:VCALENDAR", override + "\r\nEND:VCALENDAR"), "series", "2026-11-09T09:00:00Z", { title: "Only this lunch" });
  const root = new ICAL.Component(ICAL.parse(calendar));
  const series = new ICAL.Event(root.getFirstSubcomponent("vevent")!);
  for (const [day, summary, hour] of [["09", "Only this lunch", 12], ["16", "Afternoon", 16], ["23", "Lunch", 12], ["30", "Lunch", 12]] as const) {
    const detail = series.getOccurrenceDetails(ICAL.Time.fromString(`2026-11-${day}T09:00:00Z`, undefined));
    assert.equal(detail.item.summary, summary);
    assert.equal(detail.startDate.hour, hour);
  }
});

it("downloads only the selected IMAP attachment and rejects a reused UID or a body part", async () => {
  const downloads: string[] = [];
  const client = { mailbox: { uidValidity: 456n },
    fetchOne: async () => ({ bodyStructure: { type: "multipart/mixed", childNodes: [
      { type: "text/plain", part: "1" }, { type: "application/pdf", part: "2", disposition: "attachment", dispositionParameters: { filename: "notes.pdf" } },
    ] } }),
    download: async (_uid: string, part: string) => { downloads.push(part); return { content: Readable.from([Buffer.from([0, 255, 1])]) }; },
  } as unknown as ImapFlow;
  await assert.rejects(downloadMailPart(client, 1, "2", "123"), /Mailbox changed/);
  await assert.rejects(downloadMailPart(client, 1, "1", "456"), /selected attachment/);
  const file = await downloadMailPart(client, 1, "2", "456");
  assert.equal(file.data, "AP8B");
  assert.equal(file.filename, "notes.pdf");
  assert.deepEqual(downloads, ["2"]);
});

it("checks the same attachment quota when committing an upload or tool result", async () => {
  const chat = await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
  const state = user(LOCAL_USER);
  const url = `/chats/${chat.id}/files`;
  let finish!: () => void;
  const slow = new ReadableStream<Uint8Array>({ start(controller) {
    finish = () => { controller.enqueue(Uint8Array.of(1)); controller.close(); };
  } });
  const upload = artifactRoutes.request(url, { method: "POST", body: slow, duplex: "half" } as RequestInit);
  await setImmediate();
  for (let i = 0; i < 64; i++) storeChatFile(state, chat.id, "small.txt", "text/plain", Buffer.alloc(0), "generated");
  finish();
  assert.equal((await upload).status, 413);
  assert.throws(() => storeChatFile(state, chat.id, "another.txt", "text/plain", Buffer.alloc(0), "connector"), FileQuotaError);
  await chatRoutes.request(`/chats/${chat.id}`, { method: "DELETE" });
});

for (const app of ["gmail", "onedrive", "google-drive"] as const) {
  it(`carries the selected bytes through review into the ${app} action, binds its account and keeps the file after chat deletion`, async t => {
    const chat = await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
    const bytes = Buffer.alloc(300_000, 0xb1);
    const file = await (await artifactRoutes.request(`/chats/${chat.id}/files?name=sample.bin`, { method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-File-Type": "application/octet-stream" }, body: bytes })).json() as Artifact;
    assert.deepEqual(readChatFile(file.id), bytes);
    assert.throws(() => chatFile(LOCAL_USER, "different-chat", file.id));
    const fetched = await artifactRoutes.request(`/artifacts/${file.id}/download`, { method: "POST" });
    assert.equal(fetched.headers.get("X-Content-Type-Options"), "nosniff");
    assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), bytes);
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    Object.assign(conn, { state: "ready", access: "write", accounts: [{ id: "one", composioId: "ca_fixture", label: "Test account", connectedAt: 12, status: "active" }] });
    const calls: string[] = [], chunks: Buffer[] = [];
    let interrupt: (() => void) | undefined, cleanupCount = 0;
    let failCleanup = false;
    let remoteDefault = "ca_fixture";
    const selector = app === "gmail" ? "account" : "connected_account_id";
    const transfer: typeof callComposioTool = async (name, args) => {
      calls.push(name);
      if (name === "COMPOSIO_SEARCH_TOOLS") return { text: "", structured: { data: { session: { id: "fixture_session" } } } };
      assert.equal(args.session_id, "fixture_session");
      if (name === "COMPOSIO_REMOTE_WORKBENCH") {
        const code = String(args.code_to_execute);
        const chunk = /b64decode\("([^"]*)"/.exec(code);
        if (chunk) { chunks.push(Buffer.from(chunk[1], "base64")); interrupt?.(); }
        if (code.includes("os.remove")) {
          cleanupCount++;
          if (failCleanup) { failCleanup = false; throw new Error("Temporary cleanup interruption"); }
        }
        if (code.includes("hashlib")) assert.ok(code.includes(createHash("sha256").update(bytes).digest("hex")));
        const marker = /USW_[0-9a-f]{32}=/.exec(code);
        return { text: marker ? marker[0] + "fixture-key=END" : "", structured: { successful: true } };
      }
      assert.deepEqual(Buffer.concat(chunks), bytes);
      const slug = app === "gmail" ? "GMAIL_SEND_EMAIL" : app === "google-drive" ? "GOOGLEDRIVE_UPLOAD_FILE" : "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE";
      const fileField = app === "gmail" ? "attachment" : app === "google-drive" ? "file_to_upload" : "file";
      const [step] = args.tools as { tool_slug: string; account?: string; connected_account_id?: string; arguments: Record<string, unknown> }[];
      assert.equal(step.tool_slug, slug);
      assert.equal(step[selector] ?? remoteDefault, "ca_fixture");
      assert.deepEqual(step.arguments[fileField], { name: "sample.bin", mimetype: "application/octet-stream", s3key: "fixture-key" });
      if (app === "gmail") assert.equal(step.arguments.recipient_email, "user@example.test");
      else if (app === "google-drive") assert.equal(step.arguments.folder_to_upload_to, "folder_fixture_invoices");
      else assert.equal(step.arguments.conflict_behavior, "fail");
      return { text: "Delivered", structured: { data: { results: [{ tool_slug: slug, response: { successful: true } }] } } };
    };
    t.mock.method(BrokerComposio.prototype as unknown as { callProvider: typeof transfer }, "callProvider", transfer);
    const harness = startTestBroker({ providerFetch: (input, init) => globalThis.fetch(input, init) });
    t.after(() => harness.close());
    conn.readPolicy = "chat";
    const legacy = JSON.stringify([app, "ca_fixture", 12, 0, "chat"]);
    chat.readGrants = [legacy];
    const tool = fileTransfer(app, transfer, selector);
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, [tool]);
    const args = app === "gmail"
      ? { file_id: file.id, to: ["user@example.test"], subject: "Fixture", body: "Testing" }
      : app === "google-drive"
        ? { file_id: file.id, folder_id: "folder_fixture_invoices" }
        : { file_id: file.id };
    const unpinnedTool = fileTransfer(app, transfer);
    const unpinned = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, [unpinnedTool]);
    for (const fields of [args, { ...args, account: "Test account" }]) {
      const denied = await unpinned.callTool("unpinned", unpinnedTool.name, fields, AbortSignal.timeout(1000));
      assert.equal(denied.isError, true);
      assert.deepEqual(calls, []);
    }
    unpinned.stop();
    const connectorFile = storeChatFile(user(LOCAL_USER), chat.id, file.title, "text/plain", Buffer.from("fixture"), "connector");
    if (app === "gmail") {
      assert.equal((await session.callTool("connector", tool.name, { ...args, file_id: connectorFile.id })).isError, true);
    } else {
      // Cloud drive uploads accept downloaded connector files behind mandatory one-time review (and stop unattended runs).
      const connPending = session.callTool("connector", tool.name, { ...args, file_id: connectorFile.id }, AbortSignal.timeout(1500));
      await setImmediate();
      const connCard = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
      assert.ok(connCard && connCard.type === "approval");
      assert.equal(connCard.canAlways, false);
      assert.match(connCard.details!, /Downloaded from connected app/);
      session.decide({ partId: connCard.id, decision: "deny" });
      assert.equal((await connPending).isError, true);
      const unattended = new RunSession(LOCAL_USER, { ...chat, scheduledTaskId: "sched-upload" }, { provider: "test", id: "test", name: "Test" }, [tool], { unattended: true });
      try {
        const stopped = await unattended.callTool("sched-connector", tool.name, { ...args, file_id: connectorFile.id });
        assert.equal(stopped.isError, true);
        assert.ok(unattended.stoppedFor);
      } finally { unattended.stop(); }
    }
    const generatedBytes = Buffer.from("generated fixture body");
    const generatedFile = storeChatFile(user(LOCAL_USER), chat.id, "generated.txt", "text/plain", generatedBytes, "generated");
    const generatedPending = session.callTool("generated", tool.name, { ...args, file_id: generatedFile.id }, AbortSignal.timeout(1500));
    await setImmediate();
    const generatedCard = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(generatedCard && generatedCard.type === "approval");
    assert.match(generatedCard.details!, /generated\.txt/);
    assert.ok(generatedCard.details!.includes(createHash("sha256").update(generatedBytes).digest("hex")));
    session.decide({ partId: generatedCard.id, decision: "deny" });
    assert.equal((await generatedPending).isError, true);
    assert.deepEqual(calls, []);
    assert.ok((await session.callTool("missing", tool.name, { ...args, file_id: "missing" })).isError);
    if (app === "google-drive") {
      assert.ok((await session.callTool("bad-folder", tool.name, { file_id: file.id, folder_id: "../escape" })).isError);
    }
    conn.access = "read";
    assert.ok((await session.callTool("read-only", tool.name, args)).isError);
    conn.access = "write";
    assert.deepEqual(calls, []);
    for (const decision of ["deny", "approve"] as const) {
      const waiting = session.callTool(decision, tool.name, args);
      await setImmediate();
      const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
      assert.ok(card && card.type === "approval");
      assert.equal(card.kind, app === "gmail" ? "send" : "write");
      assert.equal(card.canAlways, app === "gmail");
      if (app === "gmail") assert.deepEqual(card.sensitiveScopes, [{ effect: "sendMail", target: "user@example.test" }]);
      assert.match(card.details!, /sample.bin/);
      assert.ok(card.details!.includes(createHash("sha256").update(bytes).digest("hex")));
      if (app === "onedrive") assert.equal(JSON.parse(card.details!).conflict_behavior, "fail");
      if (app === "google-drive") assert.equal(JSON.parse(card.details!).folder_to_upload_to, "folder_fixture_invoices");
      assert.deepEqual(calls, []);
      remoteDefault = "ca_changed_independently";
      session.decide({ partId: card.id, decision });
      const outcome = await waiting;
      assert.equal(outcome.isError, decision === "deny", outcome.text);
    }
    assert.equal(calls.at(-1), "COMPOSIO_MULTI_EXECUTE_TOOL");
    const waiting = session.callTool("revoked", tool.name, args);
    await setImmediate();
    const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card && card.type === "approval");
    conn.state = "disabled";
    session.decide({ partId: card.id, decision: "approve" });
    assert.equal((await waiting).isError, true);
    assert.equal(calls.filter(c => c === "COMPOSIO_MULTI_EXECUTE_TOOL").length, 1);
    assert.deepEqual(chat.readGrants, [legacy], "a transfer never grants a mailbox or drive read");
    conn.state = "ready";
    for (const stop of [false, true]) {
      const run = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, [tool]);
      const beforeChunks = chunks.length, beforeCleanup = cleanupCount;
      interrupt = () => { if (stop) run.stop(); else conn.state = "disabled"; };
      failCleanup = true;
      const waiting = run.callTool("interrupted", tool.name, args, AbortSignal.timeout(2500));
      await setImmediate();
      const card = run.current.parts?.find(p => p.type === "approval" && p.status === "pending");
      assert.ok(card && card.type === "approval");
      run.decide({ partId: card.id, decision: "approve" });
      assert.ok((await waiting).isError);
      assert.equal(chunks.length, beforeChunks + 1);
      assert.equal(cleanupCount, beforeCleanup + 2, "cleanup survives revocation and retries a transient failure");
      assert.equal(calls.filter(c => c === "COMPOSIO_MULTI_EXECUTE_TOOL").length, 1);
      conn.state = "ready";
      run.stop();
    }
    await chatRoutes.request(`/chats/${chat.id}`, { method: "DELETE" });
    assert.deepEqual(readChatFile(file.id), bytes);
    await artifactRoutes.request(`/artifacts/${file.id}`, { method: "DELETE" });
    assert.throws(() => readChatFile(file.id));
  });
}

it("reviews an iCloud occurrence and applies its edit only while its listed ETag still matches", async t => {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const harness = startTestBroker({ providerFetch: (input, init) => globalThis.fetch(input, init) });
  t.after(() => {
    harness.close();
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
  });
  const { buildICloudCalendarTools } = await import("../server/connectors/direct/caldav.ts");
  const { upsertDirectSecretAsync } = await import("../server/connectors/direct/store.ts");
  await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-calendar", email: "calendar@example.test", password: "fixture" });
  const chat = await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, buildICloudCalendarTools());
  const puts: string[] = [];
  let stale = false;
  const deletes: string[] = [];
  let tag = '"v1"';
  let revokeDuringRequest = false;
  let calendarBody = event;
  const afterRevocation: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    const path = new URL(url).pathname;
    if (revokeDuringRequest) {
      afterRevocation.push(String(opts.method));
      user(LOCAL_USER).connections.find(c => c.app === "icloud-calendar")!.state = "disabled";
    }
    if (opts.method === "PROPFIND") {
      const markup = path === "/" ? "<current-user-principal><href>/principal</href></current-user-principal>"
        : path === "/principal" ? "<calendar-home-set><href>/home/</href></calendar-home-set>"
        : "<response><resourcetype><calendar/></resourcetype><href>/home/test/</href><displayname>Test</displayname></response>";
      return new Response(markup, { status: 207 });
    }
    if (opts.method === "REPORT") {
      const expanded = String(opts.body).includes("<c:expand");
      const first = calendarBody.replace("RRULE:FREQ=WEEKLY;COUNT=5\r\n", "");
      return new Response('<response><href>/home/test/series.ics</href><getetag>' + tag + '</getetag><calendar-data>' + (expanded ? first : calendarBody) + '</calendar-data></response>', { status: 207 });
    }
    assert.equal(path, "/home/test/series.ics");
    assert.equal(new Headers(opts.headers).get("if-match"), tag);
    if (opts.method === "GET") return new Response(event);
    if (opts.method === "DELETE") {
      deletes.push(tag);
      return new Response(null, { status: stale ? 412 : 204 });
    }
    assert.equal(opts.method, "PUT");
    if (stale) return new Response(null, { status: 412 });
    puts.push(String(opts.body));
    return new Response(null, { status: 204 });
  });
  const calendars = await session.callTool("calendars", "icloud_calendar_list_calendars", {});
  assert.equal(calendars.isError, false, calendars.text);
  assert.match(calendars.text, /Test/);
  for (const id of ["first", "changed"]) {
    const listed = await session.callTool("list" + id, "icloud_calendar_list_events", { expand_recurring: true });
    const edit_id = /edit_id: ([0-9a-f-]+) \(one occurrence\)/.exec(listed.text)?.[1];
    assert.ok(edit_id, listed.text);
    const edit = session.callTool(id, "icloud_calendar_edit_event", { edit_id, title: "Reviewed" });
    await setImmediate();
    const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card && card.type === "approval");
    assert.match(JSON.stringify(card.fields), /only this event, not a whole series/i);
    assert.match(card.details!, /alice@example.test/);
    session.decide({ partId: card.id, decision: "approve" });
    const outcome = await edit;
    assert.equal(outcome.isError, stale, outcome.text);
    stale = true;
  }
  assert.equal(puts.length, 1);
  assert.match(puts[0], /RECURRENCE-ID:20261102T090000Z/);
  const action = "icloud_calendar_delete_event";
  const args = { event_href: "https://caldav.icloud.com/home/test/series.ics", title: "Untrusted title" };
  const list = async (id: string) => {
    const result = await session.callTool(id, "icloud_calendar_list_events", {});
    assert.equal(result.isError, false, result.text);
  };
  for (const invalid of ["", 'W/"v1"']) {
    tag = invalid;
    await list("invalid-list-" + invalid);
    assert.equal((await session.callTool("invalid-" + invalid, action, args)).isError, true);
  }
  assert.deepEqual(deletes, []);
  tag = '"v1"';
  await list("master");
  async function approve(id: string) {
    const gate = session.gate(id, action, args);
    await setImmediate();
    const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card && card.type === "approval");
    assert.equal(card.kind, "delete");
    assert.match(card.details!, /Entire recurring series/);
    assert.equal(JSON.parse(card.details!).version, tag);
    assert.match(card.details!, /Original/);
    assert.deepEqual(JSON.parse(card.details!)["May receive a cancellation"], ["alice@example.test"]);
    assert.doesNotMatch(card.details!, /Untrusted title/);
    session.decide({ partId: card.id, decision: "approve" });
    assert.equal(await gate, null);
  }
  await approve("refresh");
  tag = '"v2"';
  await list("refreshed");
  assert.equal((await session.execute("refresh", action, args)).isError, true);
  assert.deepEqual(deletes, []);
  await approve("precondition");
  assert.equal((await session.execute("precondition", action, args)).isError, true);
  stale = false;
  await approve("delete");
  assert.equal((await session.execute("delete", action, args)).isError, false);
  assert.deepEqual(deletes, ['"v2"', '"v2"']);
  const organizer = "ORGANIZER:mailto:calendar@example.test";
  const attendee = "ATTENDEE:mailto:alice@example.test";
  const extra = ["BEGIN:VEVENT", "UID:series", "RECURRENCE-ID:20261109T090000Z", "DTSTART:20261109T100000Z", organizer,
    "ATTENDEE:mailto:bob@example.test", "END:VEVENT"].join("\r\n");
  for (const [id, payload, label, expected] of [
    ["private", event.replace(organizer + "\r\n", "").replace(attendee + "\r\n", "").replace(/RRULE:[^\r]+\r\n/, ""), "", []],
    ["no-server-delivery", event.replace("ATTENDEE:mailto:alice", "ATTENDEE;SCHEDULE-AGENT=NONE:mailto:alice"), "", []],
    ["guest", event.replace("ORGANIZER:mailto:calendar", "ORGANIZER:mailto:host").replace("ATTENDEE:mailto:alice", "ATTENDEE:mailto:calendar"), "May receive a reply", ["host@example.test"]],
    ["exceptions", event.replace("END:VCALENDAR", extra + "\r\nEND:VCALENDAR"), "May receive a cancellation", ["alice@example.test", "bob@example.test"]],
    ["unclear", event.replace(organizer + "\r\n", ""), "unknown", []],
  ] as const) {
    calendarBody = payload;
    await list(id + "-list");
    const pending = session.callTool(id, action, args, AbortSignal.timeout(1500));
    if (label === "unknown") {
      assert.match((await pending).text, /recipients could not be verified/);
    } else {
      await setImmediate();
      const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
      assert.ok(card && card.type === "approval");
      const details = JSON.parse(card.details!);
      if (label) assert.deepEqual(details[label], expected);
      else assert.doesNotMatch(card.details!, /May receive/);
      session.decide({ partId: card.id, decision: "deny" });
      assert.ok((await pending).isError);
    }
  }
  // Explicit update and deletion rules still require a current, conditional event write.
  calendarBody = event;
  const conn = user(LOCAL_USER).connections.find(c => c.app === "icloud-calendar")!;
  conn.disclosurePolicy = "trust";
  for (const effect of ["calendarUpdate", "calendarDelete"] as const) {
    const update = effect === "calendarUpdate";
    const tool = update ? "icloud_calendar_edit_event" : action;
    const request = async (id: string) => {
      const listed = await session.callTool("list-" + id, "icloud_calendar_list_events", { expand_recurring: update });
      assert.equal(listed.isError, false, listed.text);
      if (!update) return args;
      const edit_id = /edit_id: ([0-9a-f-]+) \(one occurrence\)/.exec(listed.text)?.[1];
      assert.ok(edit_id);
      return { edit_id, title: "Approved edit" };
    };
    const pending = session.callTool("save-" + effect, tool, await request("save-" + effect), AbortSignal.timeout(2500));
    await setImmediate();
    const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card?.type === "approval");
    assert.deepEqual(card.sensitiveScopes, [{ effect, target: args.event_href }]);
    assert.ok(session.decide({ partId: card.id, decision: "approve", via: "click", always: true }));
    assert.equal((await pending).isError, false);
    for (const outdated of [false, true]) {
      stale = outdated;
      const unattended = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, buildICloudCalendarTools(), { unattended: true });
      try {
        const result = await unattended.callTool(effect + outdated, tool, await request(effect + outdated));
        assert.equal(result.isError, true);
        if (!outdated) {
          assert.match(result.text, /needs your approval/);
          assert.ok(unattended.stoppedFor);
        }
      } finally { unattended.stop(); }
    }
    stale = false;
  }
  revokeDuringRequest = true;
  const revoked = await session.callTool("revoked-mid-read", "icloud_calendar_list_events", {});
  assert.equal(revoked.isError, true, revoked.text);
  assert.deepEqual(afterRevocation, ["PROPFIND"], "revocation stops the next provider request in this read");
  session.stop();
});

it("discovers the new provider operations and applies the destination app’s permissions", async () => {
  const { connectorCatalog } = await import("../server/connectors/composio/catalog.ts");
  const { reviewFor } = await import("../server/connectors/composio/index.ts");
  const spec = connectorCatalog(async () => assert.fail("catalog workflows resolve locally"));
  const ctx = { userId: LOCAL_USER, chatId: "catalog", chatTitle: "", projectId: null, memoryAllowed: false };
  for (const [app, operation, slug] of [
    ["google-docs", "change", "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT"],
    ["google-sheets", "change", "GOOGLESHEETS_VALUES_UPDATE"],
    ["google-slides", "change", "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE"],
    ["notion", "change", "NOTION_UPDATE_PAGE"], ["onedrive", "share", "ONE_DRIVE_CREATE_LINK"],
    ["google-calendar", "read", "GOOGLECALENDAR_FREE_BUSY_QUERY"], ["outlook", "read", "OUTLOOK_SEARCH_EVENTS"],
  ]) {
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    conn.state = "ready";
    conn.access = "write";
    const guide = await spec.run({ app, operation }, ctx);
    assert.ok(guide.text.includes(slug), guide.text);
    conn.access = "read";
    const payload = { tools: [{ tool_slug: slug, arguments: app === "google-docs" ? { document_id: "document", edit_docs: [{ insertText: { location: { index: 1 }, text: "Hello" } }] } : app === "google-slides" ? { presentationId: "deck", requests: [{ insertText: { objectId: "heading", text: "Hello" } }] } : {} }] };
    assert.equal(reviewFor(LOCAL_USER, payload).outcome, operation === "read" ? "allow" : "refuse");
    if (operation === "change" || operation === "share") {
      conn.access = "write";
      conn.disclosurePolicy = undefined;
      const review = reviewFor(LOCAL_USER, payload, { privateSources: ["gmail"] });
      assert.equal(review.outcome, "ask");
      if (review.outcome === "ask") {
        assert.equal(review.grant, undefined, "disclosure review must not create an action standing grant");
        assert.deepEqual(review.request.disclosureTrustTarget, operation === "share" ? undefined : { kind: "connection", app, label: conn.name });
      }
      conn.disclosurePolicy = "trust";
      assert.equal(reviewFor(LOCAL_USER, payload, { privateSources: ["gmail"] }).outcome, operation === "share" ? "ask" : "allow");
      conn.disclosurePolicy = undefined;
    }
  }
});

it("binds mail changes to the locked mailbox generation and distinguishes Trash from permanent deletion", async () => {
  const { changeMessage } = await import("../server/connectors/direct/imap-operations.ts");
  const performed: string[] = [];
  let trash: string | undefined;
  let locked = false;
  let afterListing: (() => void) | undefined;
  const mailbox = { path: "INBOX", uidValidity: 55n };
  const client = {
    capabilities: new Map([["MOVE", true], ["UIDPLUS", true]]), enabled: new Set(),
    mailbox, list: async () => { afterListing?.(); return trash
      ? [{ path: trash, specialUse: "\\Trash", specialUseSource: "extension" }]
      : [{ path: "Projects/Trash", name: "Trash", delimiter: "/", specialUse: "\\Trash", specialUseSource: "name" }]; },
    getMailboxLock: async (folder: string) => {
      assert.equal(folder, mailbox.path);
      locked = true;
      return { release: () => { locked = false; } };
    },
    messageMove: async (_uid: string, folder: string) => { assert.ok(locked); performed.push("move " + folder); return true; },
    messageDelete: async () => { assert.ok(locked); performed.push("purge"); return true; },
  } as unknown as Parameters<typeof changeMessage>[0];
  const args = { folder: "INBOX", uid: 8, uid_validity: "55" };
  await assert.rejects(changeMessage(client, "delete", args), /no recognized Trash/);
  trash = "Lixeira";
  const { withProviderAuthority } = await import("../server/broker/provider-authority.ts");
  let allowed = true;
  afterListing = () => { allowed = false; };
  await assert.rejects(withProviderAuthority(async () => { if (!allowed) throw new Error("revoked"); },
    () => changeMessage(client, "delete", args)), /revoked/);
  assert.deepEqual(performed, []);
  assert.equal(locked, false);
  afterListing = undefined;
  await assert.rejects(changeMessage(client, "update", { ...args, action: "star", uid_validity: "21" }), /Mailbox changed/);
  await assert.rejects(changeMessage(client, "delete", { ...args, permanently_delete: true }), /already in Trash/);
  await assert.rejects(changeMessage(client, "delete", args), /destination folder changed/);
  await changeMessage(client, "delete", args, { kind: "delete", folder: trash });
  const several = { folder: "INBOX", uids: [8, 9], uid_validity: "55" }, reviewed = { kind: "delete", folder: trash } as const;
  const answering = (uidMap?: Map<number, number>) => Object.assign(client, { messageMove: async () => ({ path: "INBOX", destination: trash, uidValidity: 3n, uidMap }) });
  assert.deepEqual((await changeMessage(answering(new Map([[9, 42], [8, 41]])), "delete", several, reviewed)).moved, { folder: trash, uidValidity: "3", uids: [41, 42] }, "where each one went, in the order they were named");
  assert.equal((await changeMessage(answering(), "delete", several, reviewed)).moved, undefined, "not every server says");
  mailbox.path = trash;
  await assert.rejects(changeMessage(client, "delete", { ...args, folder: trash }), /already in Trash/);
  await changeMessage(client, "delete", { ...args, folder: trash, permanently_delete: true });
  assert.deepEqual(performed, ["move Lixeira", "purge"]);
  assert.equal(locked, false);
});

it("confines single-message moves and purges to the selected UID under negotiated IMAP capabilities", async () => {
  const { ImapFlow } = await import("imapflow");
  const { changeMessage } = await import("../server/connectors/direct/imap-operations.ts");
  // Use the installed client's command implementations, replacing only the wire and mailbox selection.
  for (const caps of [[], ["MOVE"], ["UIDPLUS"], ["IMAP4rev2"], ["IMAP4rev1", "IMAP4rev2"]]) {
    for (const purge of [false, true]) {
      const targeted = caps.includes("UIDPLUS") || caps.length === 1 && caps[0] === "IMAP4rev2";
      const native = caps.includes("MOVE") || caps.length === 1 && caps[0] === "IMAP4rev2";
      const source = new Map([[1, false], [2, true], [3, false]]);
      const copies = new Set<number>();
      const commands: string[] = [];
      const folder = purge ? "Trash" : "INBOX";
      const client = new ImapFlow({ host: "fixture.invalid", port: 993, secure: true, logger: false, disableAutoIdle: true });
      Object.assign(client, {
        state: client.states.SELECTED, mailbox: { path: folder, uidValidity: 9n }, socket: { destroyed: false },
        capabilities: new Map(caps.map(name => [name, true])),
        getMailboxLock: async () => ({ release() {} }), list: async () => [{ path: "Trash", flags: new Set(["\\Trash"]) }],
        exec: async (command: string, attributes: { value: string }[]) => {
          commands.push(command);
          assert.equal(attributes[0].value, "1");
          if (command === "UID MOVE" || command === "UID COPY") copies.add(1);
          if (command === "UID STORE") source.set(1, true);
          if (command === "UID EXPUNGE" || command === "UID MOVE") source.delete(1);
          assert.ok(["UID MOVE", "UID COPY", "UID STORE", "UID EXPUNGE"].includes(command), command);
          return { response: { attributes: [] }, next() {} };
        },
      });
      const change = changeMessage(client, "delete", { folder, uid: 1, uid_validity: "9", permanently_delete: purge }, { folder: "Trash", kind: "delete" });
      const allowed = purge ? targeted : native || targeted;
      if (allowed) await change;
      else await assert.rejects(change, /cannot safely/);
      assert.deepEqual([...source], allowed ? [[2, true], [3, false]] : [[1, false], [2, true], [3, false]]);
      assert.deepEqual([...copies], allowed && !purge ? [1] : []);
      assert.deepEqual(commands, !allowed ? [] : purge ? ["UID STORE", "UID EXPUNGE"] : native ? ["UID MOVE"] : ["UID COPY", "UID STORE", "UID EXPUNGE"]);
    }
  }
});

it("reports uncertain mail delivery and preserves both folders when fallback removal fails", async () => {
  const { changeMessage } = await import("../server/connectors/direct/imap-operations.ts");
  for (const native of [true, false]) {
    const copies: string[] = [];
    const client = { capabilities: new Map([[native ? "MOVE" : "UIDPLUS", true]]), enabled: new Set(),
      mailbox: { path: "INBOX", uidValidity: 9n }, list: async () => [{ path: "Trash" }],
      getMailboxLock: async () => ({ release() {} }), messageMove: async () => false,
      messageCopy: async (uid: string) => { copies.push(uid); return true; }, messageDelete: async () => false };
    const request = changeMessage(client as never, "delete", { folder: "INBOX", uid: 1, uid_validity: "9" }, { folder: "Trash", kind: "delete" });
    await assert.rejects(request, native ? /Move was not confirmed/ : /message was copied.*original was not confirmed/);
    assert.deepEqual(copies, native ? [] : ["1"]);
  }
});

it("attaches generated podcasts and documents to Gmail with recipient-scoped standing grants across unattended schedules", async t => {
  const { writeAudioFile } = await import("../server/store/audio.ts");
  const { connectionRoutes } = await import("../server/routes/connections.ts");
  const { newId } = await import("../server/store/db.ts");
  const { OFFICE_MIME } = await import("../shared/office.ts");
  const chat = await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
  const state = user(LOCAL_USER);
  const conn = state.connections.find(c => c.app === "gmail")!;
  Object.assign(conn, {
    state: "ready",
    access: "ask",
    standing: [],
    disclosurePolicy: "trust",
    accounts: [{ id: "one", composioId: "ca_podcast", label: "mat@example.test", connectedAt: 42, status: "active" }],
  });

  const mp3Bytes = Buffer.from("ID3-podcast-audio-fixture-bytes");
  const mp3Id = newId("art");
  writeAudioFile(mp3Id, "mp3", mp3Bytes);
  state.artifacts.unshift({
    id: mp3Id,
    chatId: chat.id,
    projectId: chat.projectId,
    kind: "audio",
    title: "Sunday Briefing — Dec 6",
    createdAt: Date.now(),
    audio: {
      seconds: 312,
      bytes: mp3Bytes.length,
      format: "mp3",
      voice: "elevenlabs",
      transcript: [
        { speaker: "Alex", text: "Welcome to your briefing. Your payroll confirmation code is PAY99881." },
        { speaker: "Sam", text: "That covers today's three calendar entries." },
      ],
    },
  });

  const docBytes = Buffer.from("PK\u0003\u0004generated-docx-fixture");
  const docArtifact = storeChatFile(state, chat.id, "Briefing.docx", OFFICE_MIME.docx, docBytes, "generated", {
    kind: "document",
    title: "Briefing",
    markdown: "# Sunday Briefing\n\nThree calendar entries.",
  });

  const delivered: Record<string, unknown>[] = [];
  const transfer: typeof callComposioTool = async (name, args) => {
    if (name === "COMPOSIO_SEARCH_TOOLS") return { text: "", structured: { data: { session: { id: "pod_session" } } } };
    if (name === "COMPOSIO_REMOTE_WORKBENCH") {
      const code = String(args.code_to_execute);
      const marker = /USW_[0-9a-f]{32}=/.exec(code);
      return { text: marker ? marker[0] + "podcast-s3-key=END" : "", structured: { successful: true } };
    }
    delivered.push(args);
    return { text: "Sent", structured: { data: { results: [{ tool_slug: "GMAIL_SEND_EMAIL", response: { successful: true } }] } } };
  };
  t.mock.method(BrokerComposio.prototype as unknown as { callProvider: typeof transfer }, "callProvider", transfer);
  const harness = startTestBroker({ providerFetch: (input, init) => globalThis.fetch(input, init) });
  t.after(() => harness.close());

  const tool = fileTransfer("gmail", transfer, "connected_account_id");
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, [tool]);
  const podcastArgs = {
    file_id: mp3Id,
    to: ["mat@example.test"],
    subject: "Sunday Briefing",
    body: "Attached is your briefing podcast.",
  };

  // 1. Voice approval cannot save a permanent sendMail grant; click approval saves recipient-scoped grant.
  const firstPending = session.callTool("pod-1", tool.name, podcastArgs, AbortSignal.timeout(3000));
  await setImmediate();
  const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
  assert.ok(card && card.type === "approval");
  assert.equal(card.kind, "send");
  assert.equal(card.canAlways, true);
  assert.deepEqual(card.sensitiveScopes, [{ effect: "sendMail", target: "mat@example.test" }]);
  const parsedDetails = JSON.parse(card.details!) as { attachments: { name: string; source: string; content?: string }[] };
  assert.equal(parsedDetails.attachments[0].name, "Sunday Briefing — Dec 6.mp3");
  assert.equal(parsedDetails.attachments[0].source, "Generated podcast in this chat");
  assert.match(parsedDetails.attachments[0].content ?? "", /PAY99881/, "lossless details must include spoken podcast transcript");
  assert.equal(session.decide({ partId: card.id, decision: "approve", via: "voice", always: true }), false);
  assert.equal(session.decide({ partId: card.id, decision: "approve", via: "click", always: true }), true);
  assert.equal((await firstPending).isError, false);
  assert.equal(delivered.length, 1);
  assert.deepEqual(conn.standing, [
    { kind: "send", accountId: "ca_podcast", connectedAt: 42, sensitive: { effect: "sendMail", target: "mat@example.test" } },
  ]);

  // 2. Unattended scheduled task sends generated podcast & generated document to the granted recipient automatically.
  const scheduledChat: Chat = { ...chat, id: newId("chat"), scheduledTaskId: "sunday-briefing", privateSources: ["google-calendar"] };
  state.chats.unshift(scheduledChat);
  state.messages[scheduledChat.id] = [];
  const schedMp3Id = newId("art");
  writeAudioFile(schedMp3Id, "mp3", mp3Bytes);
  state.artifacts.unshift({
    id: schedMp3Id,
    chatId: scheduledChat.id,
    projectId: null,
    kind: "audio",
    title: "Sunday Briefing",
    createdAt: Date.now(),
    audio: {
      seconds: 300,
      bytes: mp3Bytes.length,
      format: "mp3",
      voice: "elevenlabs",
      transcript: [{ speaker: "Alex", text: "Confirmed code PAY99881." }],
    },
  });
  const schedDoc = storeChatFile(state, scheduledChat.id, "Summary.docx", OFFICE_MIME.docx, docBytes, "generated", {
    kind: "document",
    title: "Summary",
    markdown: "# Summary",
  });
  const unattended = new RunSession(LOCAL_USER, scheduledChat, { provider: "test", id: "test", name: "Test" }, [tool], { unattended: true });
  try {
    const delivery = {
      file_id: schedMp3Id,
      additional_file_ids: [schedDoc.id],
      to: ["Mat@Example.test"],
      subject: "Sunday Briefing",
      body: "Audio and summary attached.",
    };
    const autoSend = await unattended.callTool("auto-pod", tool.name, delivery);
    assert.equal(autoSend.isError, true);
    assert.match(autoSend.text, /needs your approval/);
    assert.deepEqual([unattended.stoppedFor?.oneTimeReason, unattended.stoppedFor?.refused], ["ungrantable-action", undefined]);
    assert.equal(delivered.length, 1);
    const attended = new RunSession(LOCAL_USER, scheduledChat, { provider: "test", id: "test", name: "Test" }, [tool]);
    try {
      const manual = await attended.callTool("manual-pod", tool.name, delivery);
      assert.equal(manual.isError, false, manual.text);
    } finally { attended.stop(); }
    assert.equal(delivered.length, 2);
    const stepArgs = (delivered[1].tools as { arguments: { attachment: unknown[] } }[])[0].arguments;
    assert.equal(Array.isArray(stepArgs.attachment), true);
    assert.equal(stepArgs.attachment.length, 2);
    assert.deepEqual(stepArgs.attachment[0], { name: "Sunday Briefing.mp3", mimetype: "audio/mpeg", s3key: "podcast-s3-key" });
    assert.deepEqual(stepArgs.attachment[1], { name: "Summary.docx", mimetype: OFFICE_MIME.docx, s3key: "podcast-s3-key" });

    // Unapproved recipient or extra CC still pauses unattended scheduled task.
    const strangerRun = new RunSession(LOCAL_USER, scheduledChat, { provider: "test", id: "test", name: "Test" }, [tool], { unattended: true });
    try {
      const blocked = await strangerRun.callTool("stranger", tool.name, {
        file_id: schedMp3Id,
        to: ["mat@example.test"],
        cc: ["other@example.test"],
        subject: "Sunday Briefing",
        body: "Should pause",
      });
      assert.equal(blocked.isError, true);
      // The vault reviews each transfer, so saving this recipient could not let the next automatic run send it.
      assert.deepEqual([strangerRun.stoppedFor?.oneTimeReason, strangerRun.stoppedFor?.remember], ["ungrantable-action", undefined]);
      assert.equal(delivered.length, 2);
    } finally { strangerRun.stop(); }

    // 3. Under disclosurePolicy: "ask", private token spoken inside the podcast transcript triggers disclosure review.
    conn.disclosurePolicy = "ask";
    const askRun = new RunSession(LOCAL_USER, scheduledChat, { provider: "test", id: "test", name: "Test" }, [tool], { unattended: true });
    askRun.recordPromptSource("google-calendar", false, "Payroll code PAY99881");
    try {
      const paused = await askRun.callTool("disclosure-pause", tool.name, {
        file_id: schedMp3Id,
        to: ["mat@example.test"],
        subject: "Weekly audio",
        body: "Generic email body without the code",
      });
      assert.equal(paused.isError, true);
      assert.ok(askRun.stoppedFor);
      assert.equal(delivered.length, 2);
    } finally { askRun.stop(); }

    // 4. Bulk allow for sendMail is rejected (HTTP 400); revoking via Connections immediately stops unattended delivery.
    conn.disclosurePolicy = "trust";
    const bulkAllow = await connectionRoutes.request("/connections/gmail/sensitive-changes", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "ca_podcast", connectedAt: 42, effects: ["sendMail"], allow: true }),
    });
    assert.equal(bulkAllow.status, 400);
    const revoke = await connectionRoutes.request("/connections/gmail/sensitive-changes", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "ca_podcast", connectedAt: 42, effects: ["sendMail"], allow: false }),
    });
    assert.equal(revoke.status, 200);
    assert.deepEqual(conn.standing, []);
    const afterRevoke = new RunSession(LOCAL_USER, scheduledChat, { provider: "test", id: "test", name: "Test" }, [tool], { unattended: true });
    try {
      const stopped = await afterRevoke.callTool("revoked", tool.name, {
        file_id: schedMp3Id,
        to: ["mat@example.test"],
        subject: "Sunday Briefing",
        body: "Should stop after revoke",
      });
      assert.equal(stopped.isError, true);
      assert.ok(afterRevoke.stoppedFor);
      assert.equal(delivered.length, 2);
    } finally { afterRevoke.stop(); }
  } finally {
    unattended.stop();
    session.stop();
    await artifactRoutes.request(`/artifacts/${mp3Id}`, { method: "DELETE" });
    await artifactRoutes.request(`/artifacts/${docArtifact.id}`, { method: "DELETE" });
    await artifactRoutes.request(`/artifacts/${schedMp3Id}`, { method: "DELETE" });
    await artifactRoutes.request(`/artifacts/${schedDoc.id}`, { method: "DELETE" });
    await chatRoutes.request(`/chats/${scheduledChat.id}`, { method: "DELETE" });
    await chatRoutes.request(`/chats/${chat.id}`, { method: "DELETE" });
  }
});

it("attaches generated podcasts to direct mail with recipient-scoped sendMail grants and digest verification", async t => {
  const { writeAudioFile } = await import("../server/store/audio.ts");
  const { buildDirectMailTools } = await import("../server/connectors/direct/mail.ts");
  const { upsertDirectSecretAsync, removeAllDirectAccountsAsync } = await import("../server/connectors/direct/store.ts");
  const { newId } = await import("../server/store/db.ts");
  const harness = startTestBroker({ providerFetch: (input, init) => globalThis.fetch(input, init) });
  t.after(async () => {
    await removeAllDirectAccountsAsync(LOCAL_USER, "icloud-mail").catch(() => {});
    harness.close();
  });

  const account = await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-mail", email: "me@icloud.test", password: "app-password" });
  const state = user(LOCAL_USER);
  const conn = state.connections.find(c => c.app === "icloud-mail")!;
  Object.assign(conn, { access: "ask", disclosurePolicy: "trust", standing: [] });

  const sentPayloads: Record<string, unknown>[] = [];
  const origCall = harness.client.call.bind(harness.client);
  t.mock.method(harness.client, "call", async (method: string, params: Record<string, unknown>) => {
    if (method !== "direct.mailOp") return origCall(method, params);
    sentPayloads.push(params.args as Record<string, unknown>);
    return {
      messageId: "<direct-pod@icloud.test>",
      visible: { accepted: ["me@icloud.test"], rejected: [], unconfirmed: [] },
      blind: { accepted: 0, rejected: 0, unconfirmed: 0 },
    };
  });

  const chat = await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
  const wavBytes = Buffer.from("RIFF0000WAVE-podcast-fixture");
  const wavId = newId("art");
  writeAudioFile(wavId, "wav", wavBytes);
  state.artifacts.unshift({
    id: wavId,
    chatId: chat.id,
    projectId: null,
    kind: "audio",
    title: "Morning Brief",
    createdAt: Date.now(),
    audio: {
      seconds: 120,
      bytes: wavBytes.length,
      format: "wav",
      voice: "local",
      transcript: [{ speaker: "Alex", text: "Good morning!" }],
    },
  });
  const connectorAtt = storeChatFile(state, chat.id, "from-mail.pdf", "application/pdf", Buffer.from("%PDF"), "connector");

  const tools = buildDirectMailTools("icloud-mail");
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, tools);
  try {
    // Downloaded connector attachment stays refused.
    const refused = await session.callTool("conn-att", "icloud_mail_send", {
      to: "me@icloud.test",
      subject: "Bad",
      body: "No",
      file_id: connectorAtt.id,
      account: account.id,
    });
    assert.equal(refused.isError, true);

    // Interactive send saves recipient-scoped sendMail grant and delivers verified attachment bytes.
    const pending = session.callTool("direct-pod", "icloud_mail_send", {
      to: "me@icloud.test",
      subject: "Morning Brief",
      body: "Listen attached",
      file_id: wavId,
      account: account.id,
    }, AbortSignal.timeout(3000));
    await setImmediate();
    const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card && card.type === "approval");
    assert.equal(card.canAlways, true);
    assert.deepEqual(card.sensitiveScopes, [{ effect: "sendMail", target: "me@icloud.test" }]);
    assert.match(card.details!, /Morning Brief\.wav/);
    assert.match(card.details!, /Good morning!/);
    assert.equal(session.decide({ partId: card.id, decision: "approve", via: "click", always: true }), true);
    assert.equal((await pending).isError, false);
    assert.equal(sentPayloads.length, 1);
    const att = (sentPayloads[0].attachments as { filename: string; contentType: string; contentBase64: string; sha256: string }[])[0];
    assert.equal(att.filename, "Morning Brief.wav");
    assert.equal(att.contentType, "audio/wav");
    assert.deepEqual(Buffer.from(att.contentBase64, "base64"), wavBytes);
    assert.equal(att.sha256, createHash("sha256").update(wavBytes).digest("hex"));

    // Unattended scheduled send succeeds for granted recipient and stops for another recipient.
    const sched = new RunSession(LOCAL_USER, { ...chat, scheduledTaskId: "daily" }, { provider: "test", id: "test", name: "Test" }, tools, { unattended: true });
    try {
      const ok = await sched.callTool("sched-ok", "icloud_mail_send", {
        to: "me@icloud.test",
        subject: "Morning Brief",
        body: "Auto sent",
        file_id: wavId,
        account: account.id,
      });
      assert.equal(ok.isError, false, ok.text);
      assert.equal(sentPayloads.length, 2);
      const blocked = await sched.callTool("sched-other", "icloud_mail_send", {
        to: "stranger@icloud.test",
        subject: "Morning Brief",
        body: "Must stop",
        file_id: wavId,
        account: account.id,
      });
      assert.equal(blocked.isError, true);
      assert.ok(sched.stoppedFor);
      assert.equal(sentPayloads.length, 2);
    } finally { sched.stop(); }
  } finally {
    session.stop();
    await artifactRoutes.request(`/artifacts/${wavId}`, { method: "DELETE" });
    await artifactRoutes.request(`/artifacts/${connectorAtt.id}`, { method: "DELETE" });
    await chatRoutes.request(`/chats/${chat.id}`, { method: "DELETE" });
  }
});
