// Real connector tools, sessions, saved permissions and broker. Only the provider at the far end is a fixture.
// Each case counts the questions a person sees from both layers, and what reached the provider.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { withChatDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { buildDirectMailTools } from "../server/connectors/direct/mail.ts";
import { BrokerComposio } from "../server/broker/composio.ts";
import { digest } from "../server/broker/read-scopes.ts";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import { setOtherApp } from "../server/connectors/access.ts";
import { callComposioTool } from "../server/connectors/composio/client.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { commitConnectionPolicy } from "../server/connectors/connection-permissions.ts";
import { buildCalDavCalendarTools, buildICloudCalendarTools, buildVEventIcs, clearCalDavCaches } from "../server/connectors/direct/caldav.ts";
import { buildDropboxTools } from "../server/connectors/direct/dropbox.ts";
import { buildICloudDriveTools } from "../server/connectors/direct/icloud-drive.ts";
import { buildMacCalendarTools, clearMacCalendarCaches } from "../server/connectors/direct/mac-calendar.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections, upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { addMcpServer, customMcpToolSpecs, removeMcpServer } from "../server/connectors/mcp.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { RunSession } from "../server/engine/session.ts";
import { probeSandbox } from "../server/files/sandbox/index.ts";
import { setScheduledAccess, setScheduledReadChoice } from "../server/schedules/connectors.ts";
import { saveSchedulePermission } from "../server/schedules/consent.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { isRoutineEdit } from "../shared/account-changes.ts";
import type { DispatchPermission } from "../shared/dispatch-permissions.ts";
import { stopEvidence } from "../shared/schedule-stop.ts";
import type { AppId, ApprovalPart, Chat, ScheduleApproval, ScheduledTask } from "../shared/types.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { enrollDropbox, fakeDropbox } from "./helpers/dropbox.ts";
import { waitsForApproval } from "./helpers/wait-for-approval.ts";

const when = { start: "2026-12-14T09:00:00Z", end: "2026-12-14T10:00:00Z" };
const calendar = "https://calendar.example.test/work/";
/** "unsigned" is Always allow known only to the runtime, as it was before the broker kept its own copy. */
type Answer = "once" | "always" | "unsigned" | "deny" | "voice";
/** A task started by a person can ask. An automatic run cannot. */
type Mode = "chat" | "manual" | "automatic";

/** `cards` are shown in the chat, `prompts` come from the broker. */
interface Result {
  cards: ApprovalPart[]; prompts: DispatchPermission[]; sent: number; error?: string; text: string;
  /** What an automatic run left behind, and the click that saves it. */
  stop?: ScheduleApproval; save: () => Promise<boolean>;
}

function setup(t: TestContext) {
  resetUser(LOCAL_USER);
  const prompts: DispatchPermission[] = [];
  /** Set to answer the broker's own change review with Always allow. */
  const review = { always: false };
  const sent: string[] = [];
  const xml = (href: string, props: string) => '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>' +
    href + "</d:href><d:propstat><d:prop>" + props + "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
  const ics = buildVEventIcs({ ...when, title: "Planning", uid: "meeting", organizerEmail: "owner@example.test" });
  const broker = startTestBroker({
    classifyDisclosureForTest: async () => "low",
    reviewPermissionForTest: async p => { prompts.push(p); return p.onceOnly && !(review.always && p.changes) ? "once" : "always"; },
    providerFetch: async (input, init) => {
      const target = new URL(input instanceof Request ? input.url : String(input));
      const home = target.hostname === "caldav.icloud.com" ? "/calendars/work/" : "/work/";
      const method = String(init?.method ?? "GET");
      if (method === "PUT" || method === "DELETE") { sent.push(method); return new Response(null, { status: 201 }); }
      if (method === "GET") return new Response(ics, { status: 200, headers: { etag: '"v1"' } });
      return new Response(method === "REPORT"
        ? xml(home + "meeting.ics", '<d:getetag>"v1"</d:getetag><c:calendar-data><![CDATA[' + ics + "]]></c:calendar-data>")
        : xml(home, "<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal><c:calendar-home-set><d:href>/calendars/</d:href></c:calendar-home-set>" +
          "<d:resourcetype><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname>"), { status: 207 });
    },
  });
  broker.broker["transactions"].grants.revoke();
  t.after(() => { clearCalDavCaches(); clearMacCalendarCaches(); broker.close(); });

  let serial = 0;
  async function call(specs: ToolSpec[], tool: string, args: Record<string, unknown>, answer: Answer = "once", mode: Mode = "chat"): Promise<Result> {
    const id = "coverage-" + ++serial;
    const chat: Chat = { id, title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null, running: false, waiting: null,
      pinned: false, memoryPaused: true, preview: "", privateSources: [], ...(mode !== "chat" ? { scheduledTaskId: "fixture-task" } : {}) };
    const state = user(LOCAL_USER);
    state.chats.push(chat);
    const task: ScheduledTask = { id: "fixture-task", name: "Fixture", prompt: "Fixture", model: null, projectId: null, schedule: { kind: "daily", time: "09:00" },
      enabled: true, createdAt: 1, updatedAt: 1, nextRunAt: null, lastRunAt: 1, lastRunStatus: "running", lastRunChatId: id, runCount: serial };
    if (mode !== "chat") {
      state.schedules = [task];
      state.messages[id] = [{ id: id + "-prompt", chatId: id, role: "user", text: task.prompt, createdAt: 1 }];
    }
    const before = { prompts: prompts.length, sent: sent.length };
    const dispatch = <T>(work: () => T) => mode !== "chat"
      ? withScheduledDispatch("fixture-task." + "a".repeat(64), mode === "automatic", work) : withChatDispatch(id, work);
    return dispatch(async () => {
      const run = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, specs, { unattended: mode === "automatic" });
      const cards = () => run.current.parts?.filter((p): p is ApprovalPart => p.type === "approval") ?? [];
      const work = run.callTool(id, tool, args, AbortSignal.timeout(8000));
      try {
        while (await waitsForApproval(run, work)) {
          const card = cards().find(p => p.status === "pending");
          assert.ok(card, tool);
          const always = answer === "always" || answer === "unsigned";
          const { changeAccess } = card;
          // The route commits the signed click with the broker before the run continues.
          if (answer === "always" && changeAccess) broker.broker["transactions"].grants.changes.card(
            { partId: card.id, decision: "approve", always, via: "click", changeAccess }, () => true)?.();
          const accepted = run.decide({ ...(always && changeAccess ? { changeAccess } : {}), partId: card.id, decision: answer === "deny" ? "deny" : "approve",
            via: answer === "voice" ? "voice" : "click", always });
          assert.ok(accepted, tool + " refused " + answer + " on " + JSON.stringify(card.remember ?? card.oneTimeReason));
        }
        const result = await work;
        const stop = run.current.stoppedFor;
        const save = async () => {
          assert.ok(stop?.permissionId, tool + " cannot be saved: " + JSON.stringify(stop));
          Object.assign(task, { lastRunStatus: "needs-approval", stoppedFor: stop });
          state.messages[id]?.push(run.current);
          const evidence = JSON.parse(JSON.stringify(stopEvidence(stop)));
          return saveSchedulePermission(LOCAL_USER, { taskId: task.id, chatId: id, permissionId: stop.permissionId, evidence, commitVault: async () => {
            const commit = broker.broker["transactions"].grants.stopDecision({ ...evidence, via: "click" }, () => true);
            assert.ok(commit, tool + ": the vault does not know " + JSON.stringify(evidence));
            return commit();
          } });
        };
        return { stop, save, cards: cards(), prompts: prompts.slice(before.prompts), sent: sent.length - before.sent, text: result.text, ...(result.isError ? { error: result.text } : {}) };
      } finally { run.stop(); await work; }
    });
  }
  return { broker, call, sent, prompts, review };
}
const connection = (app: AppId) => user(LOCAL_USER).connections.find(c => c.app === app)!;
const ready = (app: AppId) => Object.assign(connection(app), { state: "ready", live: true, access: "ask", readPolicy: "allow",
  disclosurePolicy: "ask", standing: [], userDisabled: false, uninstalled: false, disconnected: false });

/** The broker's own review of an account change. It is needed once per permission, and for every one-time answer. */
const changeReviews = (r: Result) => r.prompts.filter(p => p.onceOnly).length;

type Fixture = ReturnType<typeof setup>;
/** The rule every account change must follow, whichever connector carries it. */
async function changeLaw({ call, review, broker }: Fixture, app: AppId, specs: () => ToolSpec[], tool: string, args: () => Promise<Record<string, unknown>> | Record<string, unknown>) {
  const run = async (answer?: Answer) => call(specs(), tool, await args(), answer);
  const denied = await run("deny");
  assert.equal(denied.cards.length, 1, tool + " " + JSON.stringify(await args()) + " " + denied.text);
  assert.deepEqual([denied.sent, changeReviews(denied)], [0, 0], tool + " must not reach the broker once denied");
  const spoken = await run("voice");
  assert.equal(spoken.error, undefined, tool);
  assert.equal(spoken.sent, 1, tool);
  assert.deepEqual(connection(app).standing, [], tool + ": a spoken answer saves nothing");
  const first = await run("always");
  assert.equal(first.error, undefined, tool);
  assert.equal(first.cards.length, 1, tool);
  assert.equal(first.cards[0]!.canAlways, true, tool + " " + JSON.stringify(await args()) + " must offer Always allow");
  assert.equal(first.cards[0]!.savedConsent, true, tool);
  assert.equal(first.sent, 1, tool);
  const again = await run();
  assert.equal(again.error, undefined, tool);
  assert.deepEqual(again.cards, [], tool + " must not show another chat card after Always allow");
  assert.equal(again.sent, 1, tool);
  assert.deepEqual([spoken, first, again].map(changeReviews), [1, 0, 0], tool + ": one Always allow settles both layers");

  commitConnectionPolicy(connection(app), { standing: [] });
  const revoked = await run("deny");
  assert.equal(revoked.cards.length, 1, tool + " must ask again once revoked");

  // A choice saved only by the runtime is asked about once more, on a card that can settle it.
  broker.broker["transactions"].grants.changes.clear();
  assert.equal(changeReviews(await run("unsigned")), 1, tool + ": the runtime's word is not evidence");
  review.always = true;
  const settled = await run();
  review.always = false;
  assert.deepEqual([settled.error, settled.cards.length, changeReviews(settled)], [undefined, 0, 1], tool);
  const after = await run();
  assert.deepEqual([after.error, after.cards.length, after.prompts.length, after.sent], [undefined, 0, 0, 1], tool + " is settled");
  await automaticLaw({ call, broker }, app, specs, tool, args);
}
/** An automatic run follows a routine edit allowed in chat. It never makes any other change that was only saved in a chat.
 * Saving one on the stopped card is enough for the next run, whether the runtime or the vault stopped it. */
async function automaticLaw({ call, broker }: Pick<Fixture, "call" | "broker">, app: AppId, specs: () => ToolSpec[], tool: string, args: () => Promise<Record<string, unknown>> | Record<string, unknown>) {
  const { grants } = broker.broker["transactions"];
  const state = user(LOCAL_USER);
  for (const id of ["composio", app]) setScheduledAccess(state, id, true);
  const forget = () => { grants.changes.clear(); commitConnectionPolicy(connection(app), { standing: [] }); };
  for (const stopper of ["runtime", "vault"] as const) {
    forget();
    const where = `${tool} ${JSON.stringify(await args())}, stopped by the ${stopper}`;
    const automatic = async () => call(specs(), tool, await args(), "once", "automatic");
    if (stopper === "vault") {
      const { schedules, ...access } = (await call(specs(), tool, await args(), "always")).cards[0]!.changeAccess!;
      const routine = access.changes.every(isRoutineEdit);
      assert.equal(schedules, routine || undefined, where + ": the chat card names scheduled tasks only for routine edits");
      if (routine) {
        const followed = await automatic();
        assert.deepEqual([followed.error, followed.cards.length, followed.prompts.length, followed.sent], [undefined, 0, 0, 1], where + ": follows chat");
        // As it was saved before routine edits said that they cover schedules.
        grants.changes.clear();
        grants.changes.save(access);
        const older = await automatic();
        assert.deepEqual([older.error, older.cards.length, older.prompts.length, older.sent], [undefined, 0, 0, 1], where + ": an older choice follows chat too");
        // Only a choice the vault never confirmed stops the run there.
        grants.changes.clear();
      }
    }
    const stopped = await automatic();
    assert.deepEqual([stopped.cards.length, stopped.prompts.length, stopped.sent], [0, 0, 0], where);
    assert.deepEqual([Boolean(stopped.stop?.remember), Boolean(stopped.stop?.refused), stopped.stop?.oneTimeReason],
      [stopper === "runtime", stopper === "vault", undefined], `${where}: ${JSON.stringify(stopped.stop)}`);
    const shown = stopped.stop?.refused?.changes?.list ?? stopped.stop?.changeAccess?.changes;
    assert.equal(await stopped.save(), true, where);
    const saved = grants.snapshot().saved.filter(row => row.changes);
    assert.deepEqual(saved.map(row => row.reach), saved.map(() => "everywhere"), where);
    assert.deepEqual(saved.flatMap(row => row.changes?.list ?? []), shown, where + " saves what the card lists");
    const next = await automatic();
    assert.deepEqual([next.error, next.stop, next.sent], [undefined, undefined, 1], `${where} stopped again after Always allow`);
    const chat = await call(specs(), tool, await args(), "deny");
    assert.deepEqual([chat.error, chat.cards.length, chat.sent], [undefined, 0, 1], where + ": chats are covered too");
  }
  forget();
  assert.equal((await call(specs(), tool, await args(), "once", "automatic")).sent, 0, tool + " must stop again once revoked");
  setScheduledAccess(state, app, false);
}
/** Unattended: a saved chat permission never becomes a card, and a change the broker must review stops before it is sent. */
async function scheduledLaw({ call }: Fixture, app: AppId, specs: () => ToolSpec[], tool: string, args: () => Promise<Record<string, unknown>> | Record<string, unknown>) {
  await call(specs(), tool, await args(), "always");
  const selected = await args();
  setScheduledAccess(user(LOCAL_USER), app, true);
  const result = await call(specs(), tool, selected, "once", "automatic");
  assert.deepEqual([result.cards.length, result.prompts.length, result.sent], [0, 0, 0], tool + " unattended");
  assert.ok(result.error, tool);
  assert.doesNotMatch(result.error, /could not be confirmed/i, tool + " must say why it stopped");
  return result;
}


/** Reads ask the broker at most once per account, then never again in any chat. */
async function readLaw({ call }: Fixture, specs: () => ToolSpec[], tool: string, args: Record<string, unknown>) {
  const first = await call(specs(), tool, args);
  assert.equal(first.error, undefined, tool);
  assert.ok(first.prompts.length <= 1 && first.prompts.every(p => p.accountReads), tool + " " + JSON.stringify(first.prompts));
  const next = await call(specs(), tool, args);
  assert.deepEqual([next.error, next.cards.length, next.prompts.length], [undefined, 0, 0], tool);
  return next.text;
}
async function calendarLaws(f: Fixture, app: AppId, prefix: string, specs: () => ToolSpec[]) {
  const listed = () => readLaw(f, specs, prefix + "_list_events", when);
  const event = async () => {
    // An event reference belongs to the chat that listed it, so list and change it in the same run.
    const id = /(event_id|edit_id): ([a-f0-9-]+)/.exec(await listed());
    assert.ok(id);
    return { [id[1]!]: id[2]! };
  };
  await event();
  const create = [specs, prefix + "_create_event", () => ({ title: "Planning", ...when })] as const;
  await changeLaw(f, app, ...create);
  await scheduledLaw(f, app, ...create);
}

it("Mac Calendar reads settle after one choice, and changes follow the common rule", { timeout: 30000 }, async t => {
  const f = setup(t);
  t.mock.method(MacCalendar.prototype, "available", () => true);
  t.mock.method(MacCalendar.prototype, "run", async (request: Record<string, unknown>) => {
    if (request.op === "calendars") return { calendars: [{ id: "1".repeat(64), title: "Work", source: "Fixture", writable: true }] };
    if (request.op === "list") return { events: [{ ...when, key: "b".repeat(64), version: "a".repeat(64), summary: "Planning", editable: true }] };
    if (request.op !== "verify") f.sent.push(String(request.op));
    return { ok: true };
  });
  const { client } = f.broker;
  const { calendars } = await client.call<{ calendars: { id: string }[] }>("direct.macCalendars", {});
  const { token } = await client.call<{ token: string }>("direct.macCalendarVerify", { id: calendars[0]!.id });
  await client.call("direct.macCalendarActivate", { token, alias: "Work" });
  await syncDirectAccountsFromBroker();
  syncDirectConnections(LOCAL_USER, "mac-calendar");
  ready("mac-calendar");
  await calendarLaws(f, "mac-calendar", "mac_calendar", buildMacCalendarTools);
});

for (const [app, prefix, build] of [
  ["caldav-calendar", "caldav_calendar", buildCalDavCalendarTools], ["icloud-calendar", "icloud_calendar", buildICloudCalendarTools],
] as const) {
  it(app + " reads settle after one choice, and changes follow the common rule", { timeout: 30000 }, async t => {
    const f = setup(t);
    await upsertDirectSecretAsync(LOCAL_USER, { app, email: "owner@example.test", password: "fixture-secret", ...(app === "caldav-calendar" ? { caldavUrl: calendar } : {}) });
    ready(app);
    await calendarLaws(f, app, prefix, build);
  });
}

it("Dropbox reads settle after one choice, in chats and in scheduled tasks", { timeout: 30000 }, async t => {
  const f = setup(t);
  const paths = ["/Notes.txt"];
  f.broker.setProviderFetch(async url => {
    f.sent.push(String(url));
    const file = { ".tag": "file", name: "Notes.txt", path_display: paths[0], size: 8, rev: "a1c10ce0dd78", is_downloadable: true };
    if (String(url).endsWith("/files/download")) return new Response("Planning");
    if (String(url).endsWith("/files/get_metadata")) return Response.json(file);
    return Response.json({ entries: [file], cursor: "fixture", has_more: false });
  });
  await enrollDropbox(t, f.broker.client);
  Object.assign(connection("dropbox"), { readPolicy: "allow" });
  assert.match(await readLaw(f, buildDropboxTools, "dropbox_list", {}), /Notes\.txt/);
  assert.match(await readLaw(f, buildDropboxTools, "dropbox_read", { paths }), /Planning/);
  const scheduled = () => f.call(buildDropboxTools(), "dropbox_read", { paths }, "once", "automatic");
  const on = await scheduled();
  assert.deepEqual([on.error, on.cards.length, on.prompts.length], [undefined, 0, 0], on.text);
  assert.match(on.text, /Planning/);
  setScheduledAccess(user(LOCAL_USER), "dropbox", false);
  const count = f.sent.length;
  assert.ok((await scheduled()).error, "a schedule stops when its Dropbox access is off");
  assert.equal(f.sent.length, count);
});

it("Dropbox changes follow the common rule, alone and in shared folders", { timeout: 60000 }, async t => {
  const f = setup(t), dropbox = fakeDropbox();
  f.broker.setProviderFetch(async (url, init) => {
    const before = dropbox.changes().length, reply = await dropbox.answer(url, init);
    f.sent.push(...dropbox.changes().slice(before).map(row => row.route));
    return reply;
  });
  await enrollDropbox(t, f.broker.client);
  const conn = () => ready("dropbox");
  conn();
  dropbox.add("/Team", "folder", "", { sharedId: "84528192421" });
  dropbox.add("/Plan.pdf", "file", "plan");
  let serial = 0;
  const next = (path: string) => () => ({ path: path + ++serial + ".md" });
  const file = () => { const { path } = next("/Old")(); dropbox.add(path, "file", "old"); return { path }; };
  const edit = () => ({ ...next("/Notes")(), text: "Planning" });
  await changeLaw(f, "dropbox", buildDropboxTools, "dropbox_save_file", edit);
  for (const [tool, args] of [
    ["dropbox_save_file", () => ({ ...next("/Team/Notes")(), text: "Planning" })], ["dropbox_delete", file],
    ["dropbox_share", () => ({ path: "/Plan.pdf", people: [`friend${++serial}@example.test`] })],
    ["dropbox_share", () => { dropbox.links.clear(); return { path: "/Plan.pdf", link: "anyone" }; }],
    ["dropbox_stop_sharing", () => { dropbox.members.set(dropbox.get("/Plan.pdf")!.id, [{ email: "friend@example.test", access: "viewer" }]); return { path: "/Plan.pdf", who: "friend@example.test" }; }],
  ] as const) await changeLaw(f, "dropbox", buildDropboxTools, tool, args);
  await scheduledLaw(f, "dropbox", buildDropboxTools, "dropbox_delete", file);
});

it("iCloud Drive saves follow the common rule without a second broker review", { timeout: 60000, skip: process.platform === "win32" }, async t => {
  const f = setup(t);
  const status = await probeSandbox();
  assert.equal(status.level, "os", status.detail);
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "unswitch-coverage-drive-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-drive", folderPath: root, alias: "iCloud" });
  ready("icloud-drive");
  let n = 0;
  const saved = () => { try { return readFileSync(path.join(root, "note-" + n + ".md"), "utf8"); } catch { return undefined; } };
  // Files are saved by the host worker, so count what is on disk.
  const save = async (answer?: Answer, mode?: Mode) => {
    const r = await f.call(buildICloudDriveTools(), "icloud_drive_write", { path: "note-" + ++n + ".md", content: "Planning " + n }, answer, mode);
    return { ...r, written: saved() === "Planning " + n };
  };
  const denied = await save("deny");
  assert.deepEqual([denied.cards.length, denied.written], [1, false], denied.text);
  const first = await save("always");
  assert.deepEqual([first.error, first.cards.length, first.cards[0]?.canAlways, first.written], [undefined, 1, true, true]);
  const again = await save();
  assert.deepEqual([again.error, again.cards.length, again.prompts.length, again.written], [undefined, 0, 0, true]);
  setScheduledAccess(user(LOCAL_USER), "icloud-drive", true);
  const scheduled = await save("once", "automatic");
  assert.deepEqual([scheduled.error, scheduled.cards.length, scheduled.prompts.length, scheduled.written], [undefined, 0, 0, true], "a saved permission covers a scheduled save");
  commitConnectionPolicy(connection("icloud-drive"), { standing: [] });
  const stopped = await save("once", "automatic");
  assert.deepEqual([stopped.written, stopped.stop?.remember?.kind, await stopped.save()], [false, "standing", true]);
  assert.equal((await save("once", "automatic")).written, true, "the files worker needs no copy in the vault");
  commitConnectionPolicy(connection("icloud-drive"), { standing: [] });
  assert.equal((await save("deny")).cards.length, 1);
  // The same folder may also be shared under Folders. The Drive account still owns the choice.
  for (const writePolicy of ["never", "ask"] as const) {
    const folder = { id: "fld_drive_" + writePolicy, path: root, name: "Drive", mode: "write" as const, writePolicy, addedAt: 1 };
    user(LOCAL_USER).folders = [folder];
    commitConnectionPolicy(connection("icloud-drive"), { standing: [] });
    const shared = await save("always");
    // A folder set to ask keeps asking until that setting changes, so its card must not promise more.
    const covered = writePolicy === "never";
    assert.deepEqual([shared.error, shared.cards[0]?.canAlways, shared.cards[0]?.savedConsent, folder.writePolicy], [undefined, covered, covered, writePolicy]);
    assert.equal((await save()).cards.length, covered ? 0 : 1);
  }
});

const BATCH = "COMPOSIO_MULTI_EXECUTE_TOOL";
function hosted(t: TestContext, f: Fixture) {
  t.mock.method(BrokerComposio.prototype, "composioCallTool", async (_name: string, args: Record<string, unknown>) => { f.sent.push("composio"); return confirmedBatch(args); });
  f.broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  for (const app of ["gmail", "notion"] as const) {
    ready(app).accounts = [{ id: app + "-local", composioId: "ca_fixture_" + app, label: app + "@example.test", connectedAt: 1, status: "active" }];
  }
  return () => composioSpecs(LOCAL_USER, [{ name: BATCH,
    inputSchema: { type: "object" as const, properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }], callComposioTool);
}
const step = (tool_slug: string, app: string, args: object) => ({ tool_slug, account: app + "@example.test", arguments: args });
const readMail = step("GMAIL_FETCH_EMAILS", "gmail", { max_results: 5 });
const label = step("GMAIL_ADD_LABEL_TO_EMAIL", "gmail", { message_id: "msg_fixture_0001", add_label_ids: ["Label_1"] });
const page = step("NOTION_UPDATE_ROW_DATABASE", "notion", { row_id: "row-1", properties: [{ name: "Title", type: "title", value: "Planning" }] });
const batch = (...tools: object[]) => ({ tools });

it("mixed batches: permissions saved one at a time cover every order, and one missing permission asks once", { timeout: 30000 }, async t => {
  const f = setup(t);
  const specs = hosted(t, f);
  const steps = [readMail, label, page];
  assert.deepEqual((await f.call(specs(), BATCH, batch(readMail))).cards, []);
  const reads = await f.call(specs(), BATCH, batch(readMail, readMail));
  assert.deepEqual([reads.error, reads.cards.length, reads.prompts.length], [undefined, 0, 0]);

  // Two apps in one step have no single permission to save, and the card says so.
  const both = await f.call(specs(), BATCH, batch(...steps), "deny");
  assert.deepEqual([both.cards.length, both.cards[0]?.oneTimeReason, both.sent], [1, "ungrantable-action", 0]);
  // With one app covered, the same batch offers the permission that is still missing.
  await f.call(specs(), BATCH, batch(label), "always");
  assert.equal(connection("gmail").standing.length, 1);
  const rest = await f.call(specs(), BATCH, batch(...steps), "always");
  assert.deepEqual([rest.error, rest.cards.length, rest.cards[0]?.canAlways, rest.cards[0]?.savedConsent], [undefined, 1, true, true]);
  assert.equal(connection("notion").standing.length, 1);

  for (const order of [steps, [page, readMail, label], [label, page, readMail], [page, label], [label, label], [page]]) {
    const r = await f.call(specs(), BATCH, batch(...order));
    assert.deepEqual([r.error, r.cards.length, r.sent], [undefined, 0, 1], JSON.stringify(order));
    assert.equal(r.prompts.length, 0, "saved choices cover the whole batch");
  }
  commitConnectionPolicy(connection("notion"), { standing: [] });
  assert.deepEqual((await f.call(specs(), BATCH, batch(readMail, label))).cards, []);
  assert.equal((await f.call(specs(), BATCH, batch(...steps), "deny")).cards.length, 1);
});

it("an automatic run offers no choice that the next one could not use", { timeout: 30000 }, async t => {
  const f = setup(t);
  const specs = hosted(t, f);
  const gmail = connection("gmail");
  gmail.accounts!.push({ id: "gmail-second", composioId: "ca_fixture_second", label: "second@example.test", connectedAt: 1, status: "active" });
  for (const id of ["composio", "gmail"]) setScheduledAccess(user(LOCAL_USER), id, true);
  const mail = step("GMAIL_SEND_EMAIL", "gmail", { recipient_email: "friend@example.test", subject: "Planning", body: "Hello", include_signature: false });
  for (const change of [label, mail]) {
    const second = { ...change, account: "second@example.test" };
    const twoAccounts = batch(change, second);
    const stopped = await f.call(specs(), BATCH, twoAccounts, "once", "automatic");
    assert.deepEqual([stopped.sent, stopped.stop?.remember, stopped.stop?.permissionId, stopped.stop?.oneTimeReason], [0, undefined, undefined, "ungrantable-action"], change.tool_slug);
    // Saved one account at a time, the same batch runs.
    for (const one of [change, second]) assert.equal(await (await f.call(specs(), BATCH, batch(one), "once", "automatic")).save(), true, change.tool_slug);
    const both = await f.call(specs(), BATCH, twoAccounts, "once", "automatic");
    assert.deepEqual([both.error, both.sent], [undefined, 1], change.tool_slug);
  }
});

it("scheduled runs: a covered read runs silently and a change stops with a reason, never a waiting card", { timeout: 30000 }, async t => {
  const f = setup(t);
  const specs = hosted(t, f);
  await f.call(specs(), BATCH, batch(readMail));
  const result = await scheduledLaw(f, "gmail", specs, BATCH, () => batch(step("GMAIL_SEND_EMAIL", "gmail",
    { recipient_email: "friend@example.test", subject: "Planning", body: "Hello", include_signature: false })));
  assert.match(result.error!, /needs you|person|approv|permission/i);
  // The read saved in chat covers the schedule too, so nobody approves the same account twice.
  for (const run of ["automatic", "manual", "automatic"] as const) {
    const read = await f.call(specs(), BATCH, batch(readMail), "once", run);
    assert.deepEqual([read.error, read.cards.length, read.prompts.length, read.sent], [undefined, 0, 0, 1], run);
  }
  // A stricter choice for schedules holds in the real run, whatever chats may do.
  setScheduledReadChoice(user(LOCAL_USER), "gmail", "ask");
  const stopped = await f.call(specs(), BATCH, batch(readMail), "once", "automatic");
  assert.deepEqual([Boolean(stopped.error), stopped.sent], [true, 0], "Ask first pauses an automatic run");
  assert.equal((await f.call(specs(), BATCH, batch(readMail), "once", "manual")).cards.length, 1, "Run now asks");
  assert.equal((await f.call(specs(), BATCH, batch(readMail))).cards.length, 0, "chats keep their own choice");
});

it("routine edits in scheduled runs follow chat, and Ask first stops them there alone", { timeout: 30000 }, async t => {
  const f = setup(t);
  t.mock.method(DirectAccounts.prototype, "directMailOp", async ({ op }: { op: string }) => { f.sent.push(op); return { note: "Done" }; });
  await upsertDirectSecretAsync(LOCAL_USER, { app: "imap-mail", email: "owner@example.test", password: "fixture-secret", imapHost: "in.example.test", smtpHost: "out.example.test" });
  ready("imap-mail");
  const hostedSpecs = hosted(t, f);
  const { grants } = f.broker.broker["transactions"];
  const state = user(LOCAL_USER);
  for (const [app, specs, tool, args] of [
    ["imap-mail", () => buildDirectMailTools("imap-mail"), "imap_mail_update_message", { uid: 7, uid_validity: "1", action: "mark_read" }],
    ["gmail", hostedSpecs, BATCH, batch(label)],
  ] as const) {
    for (const id of ["composio", app]) setScheduledAccess(state, id, true);
    const conn = connection(app);
    const run = async (mode: Mode, answer: Answer = "deny") => {
      const r = await f.call(specs(), tool, args, answer, mode);
      return { ...r, seen: [r.cards.length, r.prompts.length, r.sent] };
    };
    // Settings → Changes → Allow routine edits, saved by the runtime and the vault.
    commitConnectionPolicy(conn, { access: "write", standing: [] });
    const accounts = conn.accounts!.map(account => ({ app, connectedAt: account.connectedAt!,
      fingerprint: digest(app === "gmail" ? account.composioId! : account.id), changes: [{ kind: "write" as const }] }));
    for (const access of accounts) grants.changes.save({ ...access, schedules: true });
    for (const mode of ["chat", "automatic", "manual"] as const) assert.deepEqual((await run(mode)).seen, [0, 0, 1], `${app} ${mode}`);

    setScheduledReadChoice(state, app, "allow");
    assert.deepEqual((await run("automatic")).seen, [0, 0, 1], app + ": Always allow is about reads, so edits still follow chat");

    setScheduledReadChoice(state, app, "ask");
    const stopped = await run("automatic");
    assert.deepEqual([stopped.seen, stopped.stop?.permissionId], [[0, 0, 0], undefined], app + ": nothing to save that the next run would ignore");
    const asked = await run("manual", "once");
    assert.deepEqual([asked.seen[0], asked.sent, asked.cards[0]?.canAlways ?? false], [1, 1, false], app + ": a person running the task is asked");
    assert.ok(asked.cards[0]?.fields.some(field => /Ask first/.test(field.value)), app + ": the card says which setting asks");
    assert.deepEqual((await run("chat")).seen, [0, 0, 1], app + ": chats keep their own choice");

    setScheduledReadChoice(state, app, "inherit");
    assert.deepEqual((await run("automatic")).seen, [0, 0, 1], app);
    commitConnectionPolicy(conn, { access: "ask" });
    grants.changes.clear();
    assert.deepEqual((await run("automatic")).seen, [0, 0, 0], app + ": asking in chat stops a task");
  }
});

it("mail changes follow the common rule, whatever they do and wherever they put the message", { timeout: 30000 }, async t => {
  const f = setup(t);
  t.mock.method(DirectAccounts.prototype, "directMailOp", async ({ op, args }: { op: string; args: Record<string, unknown> }) => {
    if (op === "placement") return args.action === "draft" ? { folder: "Drafts", kind: "share" } : args.action === "trash" ? { folder: "Trash", kind: "delete" }
      : args.action === "archive" ? { folder: "Archive", kind: "share" }
      : args.destination_folder === "Spam" ? { folder: "Spam", kind: "delete", disposition: "junk" } : { folder: String(args.destination_folder), kind: "share" };
    f.sent.push(op);
    return op === "send" ? { visible: { accepted: ["friend@example.test"], rejected: [], unconfirmed: [] }, blind: { rejected: 0, unconfirmed: 0 } }
      : op === "draft" ? { folder: "Drafts" } : { note: "Done" };
  });
  await upsertDirectSecretAsync(LOCAL_USER, { app: "imap-mail", email: "owner@example.test", password: "fixture-secret", imapHost: "in.example.test", smtpHost: "out.example.test" });
  ready("imap-mail");
  const specs = () => buildDirectMailTools("imap-mail");
  const message = { uid: 7, uid_validity: "1" };
  const content = { subject: "Planning", body: "Hello" };
  for (const [tool, args] of [
    ["send", { to: "friend@example.test", cc: "second@example.test", ...content }], ["draft", { to: "friend@example.test", ...content }],
    ["update_message", { ...message, action: "star" }], ["update_message", { ...message, action: "archive" }],
    ["update_message", { ...message, action: "move", destination_folder: "Projects" }], ["update_message", { ...message, action: "move", destination_folder: "Spam" }],
    ["delete_message", message], ["delete_message", { ...message, folder: "Trash", permanently_delete: true }],
  ] as const) await changeLaw(f, "imap-mail", specs, "imap_mail_" + tool, () => args);
  await scheduledLaw(f, "imap-mail", specs, "imap_mail_send", () => ({ to: "friend@example.test", ...content }));
});

it("hosted changes that have a permission of their own follow the common rule", { timeout: 60000 }, async t => {
  const f = setup(t);
  const specs = hosted(t, f);
  const apps = ["gmail", "outlook", "google-calendar", "google-drive", "slack", "notion", "zoom"] as const;
  for (const app of apps) ready(app).accounts = [{ id: app + "-local", composioId: "ca_fixture_" + app, label: app + "@example.test", connectedAt: 1, status: "active" }];
  const mail = { subject: "Planning", body: "Hello" };
  for (const [app, slug, args] of [
    ["gmail", "GMAIL_SEND_EMAIL", { ...mail, recipient_email: "friend@example.test", include_signature: false }],
    ["gmail", "GMAIL_CREATE_EMAIL_DRAFT", { ...mail, recipient_email: "friend@example.test", include_signature: false }],
    ["gmail", "GMAIL_MOVE_TO_TRASH", { message_id: "msg_fixture_0001" }],
    ["outlook", "OUTLOOK_SEND_EMAIL", { ...mail, to: "friend@example.test" }],
    ["google-calendar", "GOOGLECALENDAR_CREATE_EVENT", { calendar_id: "primary", summary: "Planning", start_datetime: "2026-12-14T09:00:00", event_duration_hour: 1, timezone: "UTC" }],
    ["google-calendar", "GOOGLECALENDAR_CREATE_EVENT", { calendar_id: "primary", summary: "Planning", start_datetime: "2026-12-14T09:00:00", event_duration_hour: 1, timezone: "UTC", attendees: ["friend@example.test"] }],
    ["google-drive", "GOOGLEDRIVE_CREATE_PERMISSION", { file_id: "file-1", type: "user", role: "reader", email_address: "friend@example.test" }],
    ["slack", "SLACK_SEND_MESSAGE", { channel: "C0FIXTURE", markdown_text: "Hello" }],
    ["notion", "NOTION_UPDATE_PAGE", { page_id: "page-1", archived: true }],
    ["zoom", "ZOOM_CREATE_A_MEETING", { user_id: "me", topic: "Planning", start_time: "2026-12-14T09:00:00Z", timezone: "UTC", type: 2, duration: 30 }],
  ] as const) await changeLaw(f, app, specs, BATCH, () => batch(step(slug, app, args)));
});

it("Other apps: the broker refuses an operation outside the catalog, even after approval", { timeout: 30000 }, async t => {
  const f = setup(t);
  const specs = hosted(t, f);
  setOtherApp(LOCAL_USER, "linear", "ask", "trust", "Linear");
  for (const tool_slug of ["LINEAR_UPDATE_ISSUE", "LINEAR_LIST_ISSUES"]) {
    const r = await f.call(specs(), BATCH, batch({ tool_slug, arguments: { id: "fixture" } }));
    assert.deepEqual([r.cards.length, r.cards[0]?.oneTimeReason, r.prompts.length, r.sent], [1, "unverified-tool", 0, 0], tool_slug);
    assert.match(r.error ?? "", /Unclassified Composio operation/);
  }
});

it("custom MCP: every call has one chat review and one broker review, and automatic runs stop", { timeout: 30000, skip: process.platform === "win32" }, async t => {
  const f = setup(t);
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString());
    if (!("id" in msg)) { res.writeHead(202).end(); return; }
    if (msg.method === "tools/call") f.sent.push("mcp");
    const result = msg.method === "initialize"
      ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Fixture", version: "1" } }
      : msg.method === "tools/list" ? { tools: [{ name: "inspect", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "ok" }] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const row = await addMcpServer(LOCAL_USER, { name: "Fixture", transport: "http", url: "http://127.0.0.1:" + address.port + "/mcp", access: "ask" });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const specs = await customMcpToolSpecs(LOCAL_USER);
  const tool = specs.find(s => s.name.includes(row.id))!.name;
  const denied = await f.call(specs, tool, { field: "Planning" }, "deny");
  assert.deepEqual([denied.cards.length, denied.prompts.length, denied.sent], [1, 0, 0]);
  for (const answer of ["once", "voice", "once"] as const) {
    const r = await f.call(specs, tool, { field: "Planning" }, answer);
    assert.deepEqual([r.error, r.cards.length, r.cards[0]?.oneTimeReason, changeReviews(r), r.sent], [undefined, 1, "unverified-tool", 1, 1]);
  }
  setScheduledAccess(user(LOCAL_USER), "mcp:" + row.id, true);
  const automatic = await f.call(specs, tool, { field: "Planning" }, "once", "automatic");
  assert.deepEqual([automatic.prompts.length, automatic.sent], [0, 0]);
  assert.ok(automatic.error);
  await removeMcpServer(LOCAL_USER, row.id);
});
