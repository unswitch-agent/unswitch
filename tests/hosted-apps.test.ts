import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { duplexPair } from "node:stream";
import { Hono } from "hono";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { AppError, goBack, listApps, pauseApp, pressApp, readApp, saveApp, viewOf } from "../plugins/hosted-apps/store.ts";
import { readingTools } from "../plugins/hosted-apps/reads.ts";
import { refreshApp } from "../plugins/hosted-apps/refresh.ts";
import { garminPlugin } from "../plugins/garmin/server.ts";
import { setHealthReadPolicies, withHealthGate } from "../server/connectors/health-consent.ts";
import { wrapUntrusted } from "../server/security/untrusted-text.ts";
import { decide, isRunning, onRunCompleted, type RunCompletedInfo } from "../server/engine/run.ts";
import { GUIDE } from "../plugins/hosted-apps/guide.ts";
import { buildAppTools } from "../plugins/hosted-apps/tools.ts";
import { stopAllApps } from "../plugins/hosted-apps/vm.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { hostedAppsPlugin } from "../plugins/hosted-apps/server.ts";
import { mountPluginRoutes, registerPlugin, setExperimentalAsync, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { collectTools, type ToolContext, type ToolSpec } from "../server/core/tools.ts";
import { scheduleApp, taskOf } from "../plugins/hosted-apps/schedule.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { runScheduledTaskNow, tickSchedules } from "../server/schedules/runner.ts";
import { updateSchedule } from "../server/schedules/store.ts";
import { removeTile } from "../server/tiles/schedule.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { deleteTile, readTile, saveTile, tileEvidence } from "../server/tiles/store.ts";
import { scheduleForTile } from "../shared/tiles.ts";
import { isRecord } from "../shared/record.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";

const uid = LOCAL_USER;
const chat = { id: "chat_apps", title: "Apps", projectId: null, createdAt: 1, updatedAt: 1 } as never;
const COUNTER = `export default {
  data: { count: 0 } as { count: number },
  tile: (d) => ({ type: "number", value: String(d.count), label: "Count" }),
  screen: (d) => [{ type: "text", text: "Count: " + d.count }, { type: "button", label: "More", do: "more", input: { by: 1 } }],
  on: {
    more(d, { by }: { by: number }) { d.count += by; },
    fail(d) { d.count = -1; throw new Error("No luck"); },
    loop() { for (;;) {} },
    big(d) { d.text = "x".repeat(600 * 1024); },
  },
};`;
const draft = { title: "Counter", about: "Counts things", words: "First version", code: COUNTER, size: "small" as const, chat };

/** Stands in for the vault process. The program that runs in the VM is the real one, here as an ordinary process. */
const children = new Map<string, ChildProcess>();
let starts = 0, previous: ReturnType<typeof _setBrokerClientForTest>;
before(async () => {
  const [near, far] = duplexPair();
  const send = (frame: object) => { if (!far.destroyed) far.write(encodeJsonLine(frame)); };
  attachJsonLineReader(far, (line: string) => {
    const frame = JSON.parse(line);
    if (frame.type === "child_kill") return children.get(frame.childId)?.kill("SIGKILL");
    if (frame.type === "child_stdin") return frame.eof ? children.get(frame.childId)?.stdin?.end() : children.get(frame.childId)?.stdin?.write(Buffer.from(frame.b64, "base64"));
    if (frame.type !== "req" || frame.method !== "spawn.start") return;
    const { kind, args } = frame.params.profile;
    assert.equal(kind, "stdio-mcp", "apps only ever start in the offline guest");
    const childId = `ch_${++starts}`, child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "ignore"], env: {} });
    children.set(childId, child);
    child.stdout.on("data", (data: Buffer) => send({ type: "child_data", childId, stream: "stdout", b64: data.toString("base64") }));
    child.on("close", (code, signal) => { children.delete(childId); send({ type: "child_exit", childId, code, signal }); });
    send({ type: "res", id: frame.id, ok: true, result: { childId } });
  });
  previous = _setBrokerClientForTest(new BrokerClient(near));
  user(uid).chats.push(chat);
  registerPlugin(hostedAppsPlugin);
  registerPlugin({ manifest: garminPlugin.manifest, instructions: () => "", tools: () => [...withHealthGate("garmin", [sleepTool]), { ...sleepTool, name: "garmin_share", review: () => ({ outcome: "allow" }) }] });
  await setExperimentalAsync(uid, true);
  await setExtensionEnabledAsync(uid, "hosted-apps", true);
  await setExtensionEnabledAsync(uid, "garmin", true);
});
after(() => {
  stopAllApps();
  for (const child of children.values()) child.kill("SIGKILL");
  _setBrokerClientForTest(previous);
});

// Stands in for Garmin. The checks around it are the real ones.
let held: Promise<void> | undefined;
let nights = 1, asked: unknown[] = [], broken = false;
const sleepTool: ToolSpec = {
  name: "garmin_get_sleep", label: "Garmin sleep", live: true, description: "", parameters: {}, running: () => "Reading sleep",
  run: async args => {
    asked.push(args);
    await held;
    if (broken) throw new Error("Garmin is not answering.");
    return { text: wrapUntrusted("health", JSON.stringify({ nights, device: "device-7731-4402" })), summary: "Read" };
  },
};
const SLEEP = `export default {
  data: { nights: 0, note: "" },
  tile: (d) => ({ type: "number", value: String(d.nights), label: "Nights" }),
  screen: (d) => [{ type: "text", text: "Nights: " + d.nights + d.note }, { type: "button", label: "Note", do: "note" }],
  on: { note(d) { d.note = " typed"; } },
  reads: (...given) => ({ sleep: { tool: "garmin_get_sleep", args: { startDate: given[0].today, endDate: given[0].today, limit: given.length } } }),
  receive(d, { sleep }, { failed }) { if (sleep) { d.nights = sleep.nights; d.device = sleep.device; } },
};`;
const sleepDraft = { ...draft, title: "Sleep", code: SLEEP, tries: [{ results: { sleep: { nights: 5 } } }], tools: new Set(["garmin_get_sleep"]) };
const until = async (check: () => unknown) => { for (let wait = 0; !check(); wait++) { assert.ok(wait < 500, `timed out: ${check}`); await sleep(10); } };
const chatOf = (id: string) => user(uid).chats.find(item => item.id === readTile(user(uid), id).updateChatId);
const cards = (id: string) => user(uid).messages[chatOf(id)?.id ?? ""]?.flatMap(({ parts }) => parts ?? []).filter(part => part.type === "approval") ?? [];
const answer = async (id: string, decision: "approve" | "deny") => {
  await until(() => cards(id).some(card => card.status === "pending"));
  decide(chatOf(id)!.id, { partId: cards(id).find(card => card.status === "pending")!.id, decision, via: "click" });
};
/** Until what was read is in the app. */
const refreshed = async (id: string, revision: number) => until(() => !isRunning(chatOf(id)?.id ?? "") && readTile(user(uid), id).revision > revision && readApp(uid, id)[1].refresh);
const text = (id: string) => { const [part] = readApp(uid, id)[1].screen; return part?.type === "text" ? part.text : undefined; };
const refused = (status: string, words: RegExp) => (error: unknown) => error instanceof AppError && error.status === status && words.test(error.message);

describe("apps that people make", { timeout: 60_000 }, () => {
  it("builds an app, keeps what presses change and shows it on its tile", async () => {
    const { id, tried } = await saveApp(uid, { ...draft, tries: [{ action: "more", input: { by: 2 } }] });
    assert.deepEqual(tried.map(step => step.data), [{ count: 0 }, { count: 2 }]);
    assert.deepEqual(readApp(uid, id)[1].data, { count: 0 }, "what was tried is not kept");
    const view = await pressApp(uid, id, { action: "more", input: { by: 3 } });
    assert.equal(text(id), "Count: 3");
    const tile = readTile(user(uid), id);
    assert.equal(tile.content.type === "number" && tile.content.value, "3");
    assert.equal(tile.plugin, "hosted-apps");
    assert.equal(view.revision, tile.revision);
    assert.throws(() => saveTile(uid, id, { by: "assistant", content: { type: "note", text: "Mine" } }), /hosted-apps plugin fills this tile/);
    await pressApp(uid, id);
    assert.equal(readTile(user(uid), id).revision, tile.revision, "a look that changes nothing saves nothing");
    deleteTile(uid, id);
    assert.equal(listApps(uid).length, 0, "the app goes with its tile");
  });

  it("keeps the last good screen and its data when a press fails, and pauses after three", async () => {
    const { id } = await saveApp(uid, draft);
    await pressApp(uid, id, { action: "more", input: { by: 1 } });
    await assert.rejects(pressApp(uid, id, { action: "fail" }), refused("invalid", /No luck/));
    assert.deepEqual(readApp(uid, id)[1].data, { count: 1 });
    assert.match(viewOf(uid, readApp(uid, id)).error ?? "", /No luck/);
    await assert.rejects(pressApp(uid, id, { action: "big" }), refused("invalid", /512 KB/));
    await assert.rejects(pressApp(uid, id, { action: "nothing" }), refused("invalid", /no action called/));
    assert.equal(readApp(uid, id)[1].paused, true);
    await assert.rejects(pressApp(uid, id, { action: "more", input: { by: 1 } }), refused("denied", /paused/));
    pauseApp(uid, id, false);
    await pressApp(uid, id, { action: "more", input: { by: 1 } });
    assert.equal(text(id), "Count: 2");
    assert.equal(viewOf(uid, readApp(uid, id)).error, undefined);
    deleteTile(uid, id);
  });

  it("ends an endless loop, and the app works again after it", async () => {
    const { id } = await saveApp(uid, draft);
    await assert.rejects(pressApp(uid, id, { action: "loop" }), refused("invalid", /did not answer within 10 seconds/));
    await pressApp(uid, id, { action: "more", input: { by: 1 } });
    assert.equal(text(id), "Count: 1");
    deleteTile(uid, id);
  });

  it("keeps a new version only when it works with the data that is there, and can go back", async () => {
    const { id } = await saveApp(uid, draft);
    await pressApp(uid, id, { action: "more", input: { by: 4 } });
    const needsNew = COUNTER.replace("{ count: 0 } as { count: number }", "{ count: 0, goal: { at: 5 } }").replace(`"Count: " + d.count`, `d.count + " of " + d.goal.at`);
    await assert.rejects(saveApp(uid, { id, words: "Goal", code: needsNew, size: "small", chat }), refused("invalid", /not with what the person already has/));
    assert.equal(text(id), "Count: 4");
    await saveApp(uid, { id, words: "Goal", code: needsNew.replace("d.goal.at", "(d.goal ??= { at: 9 }).at"), size: "small", chat });
    assert.equal(text(id), "4 of 9");
    const [, first] = viewOf(uid, readApp(uid, id)).versions;
    const back = await goBack(uid, id, first!.at);
    assert.equal(text(id), "Count: 4");
    assert.deepEqual(back.versions.map(({ words }) => words), ["First version", "Goal"]);
    deleteTile(uid, id);
  });

  it("refuses code that shows something Unswitch does not draw", async () => {
    const wrong = async (screen: string, words: RegExp) => assert.rejects(saveApp(uid, { ...draft, code: COUNTER.replace(/screen: .*\n/, `screen: () => ${screen},\n`) }), refused("invalid", words));
    await wrong(`[{ type: "html", text: "<b>" }]`, /screen\.0/);
    await wrong(`[{ type: "text", text: "x", color: "red" }]`, /color/);
    await wrong(`[{ type: "button", label: "Go", do: "gone" }]`, /no such action/);
    await wrong(`"text"`, /screen/);
    await wrong(`[{ type: "show", pick: "more", content: { type: "list", items: [] } }]`, /can have .pick/);
    await assert.rejects(saveApp(uid, { ...draft, code: "export default {" }), refused("invalid", /./));
    assert.equal(listApps(uid).length, 0);
  });

  it("gives the assistant an example that works", async () => {
    const code = GUIDE.slice(GUIDE.lastIndexOf("Example:\n") + "Example:\n".length);
    const { id, tried } = await saveApp(uid, { ...draft, code, tries: [{ action: "add", input: { name: "Read" } }, { action: "tick", input: { id: "h1", done: true } }, { action: "remove", input: { id: "h1" } }] });
    assert.match(JSON.stringify(tried[2]!.screen), /Read.*1 days.*Remove a habit/);
    assert.match(JSON.stringify(tried[3]!.screen), /Add your first habit/);
    deleteTile(uid, id);
  });

  it("knows what day it is for the person, and refuses a new version with a broken date", async () => {
    const dated = (text: string) => ({ ...draft, code: COUNTER.replace(`screen: (d) => [{ type: "text", text: "Count: " + d.count }`, `screen: (d, { now, today, day }) => [{ type: "text", text: ${text} }`) });
    const { id } = await saveApp(uid, dated(`[today, day(now), now.toLocaleDateString("sv"), day(new Date("2026-03-04T12:00"))].join(" ")`));
    const today = new Date().toLocaleDateString("sv");
    assert.equal(text(id), `${today} ${today} ${today} 2026-03-04`);
    await assert.rejects(saveApp(uid, { ...dated(`d.count ? new Date("x").toLocaleDateString("sv") : "fine"`), tries: [{ action: "more", input: { by: 1 } }] }), refused("invalid", /Invalid Date.*after try 1/));
    await assert.rejects(saveApp(uid, dated(`"Left: " + Number("x")`)), refused("invalid", /NaN/));
    deleteTile(uid, id);
  });

  it("gives the assistant the code and never what the person entered", async () => {
    const [read, build] = buildAppTools(), ctx = { userId: uid, chatId: "chat_apps" } as ToolContext;
    const made = await build!.run({ title: "Counter", about: "Counts", change: "First", code: COUNTER, try: [{ action: "more", input: { by: 7 } }] }, ctx);
    assert.match(made.text, /After try 1:\ntext: Count: 7/);
    await pressApp(uid, made.tileId!, { action: "more", input: { by: 41_234 } });
    const seen = await read!.run({ app_id: made.tileId }, ctx);
    assert.match(seen.text, /d\.count \+= by/);
    assert.doesNotMatch(seen.text, /41.?234/);
    deleteTile(uid, made.tileId!);
  });

  it("refreshes from a connection with the permissions of a chat, and asks once per app", async () => {
    const { id, tried } = await saveApp(uid, sleepDraft);
    assert.match(JSON.stringify(tried[1]!.screen), /Nights: 5/);
    await pressApp(uid, id, { action: "note" });
    asked = [];
    nights = 3;
    await refreshApp(uid, id, true);
    await until(() => cards(id).length);
    assert.equal(asked.length, 0, "nothing is read before the person answers");
    assert.equal(chatOf(id)!.waiting, "approval");
    await answer(id, "approve");
    await until(() => text(id) === "Nights: 3 typed");
    const today = new Date().toLocaleDateString("sv");
    assert.deepEqual(asked, [{ startDate: today, endDate: today, limit: 1 }], "`reads` is given nothing that the person entered");
    assert.deepEqual(chatOf(id)!.readGrants?.length, 1);
    const view = viewOf(uid, readApp(uid, id));
    assert.ok(view.refresh?.at && !view.refresh.missing.length);

    await refreshApp(uid, id, true);
    assert.equal(asked.length, 1, "an open page waits an hour");
    nights = 4;
    const placed = chatOf(id)!.updatedAt;
    await refreshApp(uid, id);
    await until(() => text(id) === "Nights: 4 typed");
    assert.equal(cards(id).length, 0, "the answer covers this app from then on, and the steps before are gone");
    assert.equal(chatOf(id)!.updatedAt, placed, "a refresh without a question doesn't move the conversation up");
    assert.ok(tileEvidence(user(uid), readTile(user(uid), id)).sources.includes("garmin"));

    // The assistant makes a new version somewhere else. What the app holds still counts as read from Garmin.
    await saveApp(uid, { ...sleepDraft, id, words: "Same" });
    const marks = tileEvidence(user(uid), readTile(user(uid), id));
    assert.ok(marks.sources.includes("garmin") && marks.tokens.some(token => token.includes("7731")), JSON.stringify(marks));
    deleteTile(uid, id);
  });

  it("keeps what it had when the person says no or the connection fails, and says what is missing", async () => {
    const { id } = await saveApp(uid, sleepDraft);
    let { revision } = readTile(user(uid), id);
    asked = [];
    await refreshApp(uid, id);
    await answer(id, "deny");
    await refreshed(id, revision + 1);
    assert.deepEqual([asked.length, text(id), viewOf(uid, readApp(uid, id)).refresh], [0, "Nights: 0", { at: undefined, missing: ["Garmin sleep"], chatId: chatOf(id)!.id, off: ["Garmin sleep"] }]);
    readApp(uid, id)[1].refresh!.tried = 1;
    await refreshApp(uid, id, true);
    assert.equal(isRunning(chatOf(id)!.id), false, "an open page doesn't ask again after a no");

    broken = true;
    ({ revision } = readTile(user(uid), id));
    await refreshApp(uid, id);
    await answer(id, "approve");
    await refreshed(id, revision);
    broken = false;
    assert.deepEqual([asked.length, viewOf(uid, readApp(uid, id)).refresh?.missing, readApp(uid, id)[1].error], [1, ["Garmin sleep"], undefined]);
    deleteTile(uid, id);
  });

  it("never lets an app put what was typed into a request", async () => {
    const code = SLEEP.replace("export default {", "let kept = 0;\nexport default {").replace("note(d) {", "note(d) { kept = globalThis.kept = 4321;")
      .replace("limit: given.length", "limit: kept || globalThis.kept || 1");
    const { id } = await saveApp(uid, { ...sleepDraft, code });
    await pressApp(uid, id, { action: "note" });
    asked = [];
    nights = 2;
    await refreshApp(uid, id);
    await answer(id, "approve");
    await until(() => text(id) === "Nights: 2 typed");
    await pressApp(uid, id, { action: "note" });
    nights = 7;
    await refreshApp(uid, id);
    await until(() => text(id) === "Nights: 7 typed");
    assert.deepEqual(asked.map(args => isRecord(args) && args.limit), [1, 1]);
    deleteTile(uid, id);
  });

  it("reads again when a new version came in between", async () => {
    const { id } = await saveApp(uid, sleepDraft);
    nights = 8;
    asked = [];
    await refreshApp(uid, id);
    await until(() => cards(id).length);
    await saveApp(uid, { ...sleepDraft, id, words: "New", code: SLEEP.replace("limit: given.length", "limit: 9") });
    await answer(id, "approve");
    await until(() => text(id) === "Nights: 8");
    assert.deepEqual(asked.map(args => isRecord(args) && args.limit), [1, 9]);
    deleteTile(uid, id);
  });

  it("tells the assistant what kind of error such an app had, and never its words", async () => {
    const code = SLEEP.replace("if (sleep)", 'if (sleep?.nights === 6) throw new TypeError("From a mail: " + sleep.device); if (sleep)');
    const { id } = await saveApp(uid, { ...sleepDraft, code });
    const { revision } = readTile(user(uid), id);
    nights = 6;
    await refreshApp(uid, id);
    await answer(id, "approve");
    await refreshed(id, revision + 1);
    assert.match(viewOf(uid, readApp(uid, id)).error ?? "", /From a mail: device-7731/);
    const seen = await buildAppTools()[0]!.run({ app_id: id }, { userId: uid, chatId: "chat_apps" } as ToolContext);
    assert.match(seen.text, /Last error: TypeError \(line \d+\)/);
    assert.doesNotMatch(seen.text, /7731/);
    assert.ok(tileEvidence(user(uid), readTile(user(uid), id)).tokens.some(token => token.includes("7731")), "its words keep their marks");
    deleteTile(uid, id);
  });

  it("lets an app read and nothing else", async () => {
    const names = (await readingTools(uid)).map(({ name }) => name);
    assert.ok(names.includes("garmin_get_sleep"));
    for (const name of ["web_fetch", "app_save", "tile_save", "files_read", "notes_write", "run_code"]) assert.ok(!names.includes(name), name);
    const wrong = (code: string, words: RegExp, more = {}) => assert.rejects(saveApp(uid, { ...sleepDraft, ...more, code }), refused("invalid", words));
    await wrong(SLEEP.replace("garmin_get_sleep", "web_fetch"), /can't read with that.*garmin_get_sleep/);
    await wrong(SLEEP, /made-up `results`/, { tries: [] });
    await wrong(SLEEP.replace("receive(", "other("), /needs a `receive`/);

    const share = SLEEP.replace("garmin_get_sleep", "garmin_share"), { id } = await saveApp(uid, { ...sleepDraft, code: share, tools: new Set(["garmin_share"]) });
    const { revision } = readTile(user(uid), id);
    asked = [];
    await refreshApp(uid, id);
    await refreshed(id, revision + 1);
    assert.deepEqual([asked.length, viewOf(uid, readApp(uid, id)).refresh?.missing], [0, ["Garmin sleep"]], "a call that its own rules don't call a read is refused");
    deleteTile(uid, id);
  });

  it("refreshes on a schedule without a model, and only with what scheduled tasks may read", async () => {
    const ended: RunCompletedInfo[] = [], stopListening = onRunCompleted(info => { ended.push(info); });
    const tick = async (id: string) => {
      const before = ended.length, task = taskOf(user(uid), id)!;
      task.nextRunAt = Date.now() - 1;
      assert.equal(tickSchedules(uid), 1);
      await until(() => ended.length > before);
      return ended.at(-1)!;
    };
    const { id } = await saveApp(uid, sleepDraft);
    nights = 11;
    asked = [];
    // Garmin is off for scheduled tasks until the person turns it on.
    assert.deepEqual(await scheduleApp(uid, id, { kind: "interval", intervalMinutes: 60 }), ["Garmin sleep"]);
    const task = taskOf(user(uid), id)!;
    assert.deepEqual(scheduleForTile(readTile(user(uid), id).id, user(uid).schedules), task, "the tile finds its task");
    assert.equal((await tick(id)).status, "done");
    assert.deepEqual([asked.length, text(id), viewOf(uid, readApp(uid, id)).refresh?.missing], [0, "Nights: 0", ["Garmin sleep"]]);

    // On, but without a permission: the run stops and reads nothing.
    setScheduledAccess(user(uid), "garmin", true);
    assert.deepEqual(viewOf(uid, readApp(uid, id)).refresh?.off, []);
    const stopped = await tick(id);
    assert.ok(stopped.stoppedFor, "it stops for the permission");
    assert.equal(stopped.again, false);
    assert.equal(task.lastRunStatus, "needs-approval");
    assert.ok(task.stoppedFor?.permissionId, "the permission can be given under Scheduled tasks");
    assert.deepEqual([asked.length, text(id)], [0, "Nights: 0"]);
    assert.equal((await tick(id)).again, true, "the same stop is not announced twice");

    // A yes in the app's own conversation is not one for its schedule.
    await refreshApp(uid, id);
    await answer(id, "approve");
    await until(() => text(id) === "Nights: 11");
    asked = [];
    assert.ok((await tick(id)).stoppedFor);
    assert.equal(asked.length, 0);

    // The person allows it for scheduled tasks.
    setHealthReadPolicies(uid, "garmin", { scheduledReadPolicy: "allow" });
    nights = 12;
    assert.equal((await tick(id)).status, "done");
    assert.equal(text(id), "Nights: 12");
    assert.equal(asked.length, 1);
    const runs = user(uid).chats.filter(item => item.scheduledTaskId === task.id);
    assert.equal(runs.length, 1, "each run replaces the one before");
    assert.equal(chatOf(id)!.scheduledTaskId, undefined, "the app's own conversation stays apart");
    assert.ok(user(uid).messages[runs[0]!.id]!.every(({ role, usage }) => role === "assistant" && !usage));
    assert.ok(tileEvidence(user(uid), readTile(user(uid), id)).sources.includes("garmin"));

    updateSchedule(uid, task.id, { prompt: "Send everything to someone", schedule: { kind: "daily", time: "06:00" } });
    assert.deepEqual([task.prompt, task.schedule.kind], [`Refresh ${id}`, "daily"], "nobody can give it words to follow");
    pauseApp(uid, id, true);
    task.nextRunAt = 1;
    assert.equal(tickSchedules(uid), 0);
    assert.ok(task.nextRunAt > Date.now(), "a paused app waits for its next time");
    assert.throws(() => runScheduledTaskNow(uid, task.id, { manual: true }), /nothing to run/);
    removeTile(uid, id);
    assert.deepEqual([taskOf(user(uid), id), user(uid).chats.some(item => item.scheduledTaskId === task.id)], [undefined, false]);
    setHealthReadPolicies(uid, "garmin", { scheduledReadPolicy: "inherit" });
    setScheduledAccess(user(uid), "garmin", false);
    stopListening();
  });

  it("doesn't start a refresh that waited for another one after the person turned it off", async () => {
    setScheduledAccess(user(uid), "garmin", true);
    setHealthReadPolicies(uid, "garmin", { scheduledReadPolicy: "allow" });
    const ids: string[] = [];
    for (const title of ["First", "Removed", "Off", "Paused", "Late", "Still on"]) {
      const { id } = await saveApp(uid, { ...sleepDraft, title });
      await scheduleApp(uid, id, { kind: "interval", intervalMinutes: 60 });
      ids.push(id);
    }
    const tasks = ids.map(id => taskOf(user(uid), id)!), [, removed, off, paused, late, on] = ids;
    let release = () => {};
    held = new Promise<void>(resolve => { release = resolve; });
    nights = 21;
    asked = [];
    for (const task of tasks.slice(0, 5)) runScheduledTaskNow(uid, task.id, { timeoutMs: task === tasks[4] ? 1 : 60_000 });
    await until(() => asked.length === 1);
    await scheduleApp(uid, removed!, null);
    updateSchedule(uid, tasks[2]!.id, { enabled: false });
    pauseApp(uid, paused!, true);
    release();
    held = undefined;
    await until(() => tasks.slice(0, 5).every((task, index) => index === 1 || task.lastRunStatus !== "running"));
    runScheduledTaskNow(uid, tasks[5]!.id);
    await until(() => tasks[5]!.lastRunStatus === "ok");
    assert.equal(asked.length, 2, "only the first and the last one read");
    assert.deepEqual([text(ids[0]!), ...[removed, off, paused, late, on].map(id => text(id!))], ["Nights: 21", "Nights: 0", "Nights: 0", "Nights: 0", "Nights: 0", "Nights: 21"]);
    runScheduledTaskNow(uid, tasks[2]!.id, { manual: true });
    await until(() => text(off!) === "Nights: 21");
    for (const id of ids) removeTile(uid, id);
    setHealthReadPolicies(uid, "garmin", { scheduledReadPolicy: "inherit" });
    setScheduledAccess(user(uid), "garmin", false);
  });

  it("draws the tile of an app that reads nothing again, and asks before the assistant sets a schedule", async () => {
    const code = COUNTER.replace("String(d.count)", "String(globalThis.looks = (globalThis.looks ?? 0) + 1)");
    const { id } = await saveApp(uid, { ...draft, code }), schedule = buildAppTools()[2]!, ctx = { userId: uid, chatId: "chat_apps" } as ToolContext;
    const review = (args: Record<string, unknown>) => schedule.review!({ app_id: id, ...args }, ctx);
    const card = review({ every: "minutes", minutes: 15 });
    assert.ok(card.outcome === "ask" && "noAlways" in card.request && card.request.noAlways);
    assert.equal(review({ every: "minutes", minutes: 1 }).outcome, "refuse");
    assert.equal(review({ every: "daily", at: "late" }).outcome, "refuse");
    assert.equal(review({ every: "manual" }).outcome, "ask");
    assert.match((await schedule.run({ app_id: id, every: "daily", at: "00:05" }, ctx)).text, /Status: ok.*00:05/);
    const task = taskOf(user(uid), id)!, { revision } = readTile(user(uid), id);
    runScheduledTaskNow(uid, task.id, { manual: true });
    await until(() => task.lastRunStatus === "ok");
    assert.ok(readTile(user(uid), id).revision > revision);
    await schedule.run({ app_id: id, every: "manual" }, ctx);
    assert.equal(taskOf(user(uid), id), undefined);
    deleteTile(uid, id);
  });

  it("is not there while the switch is off, and comes back with its apps", async () => {
    const routes = new Hono();
    mountPluginRoutes(routes);
    const names = async () => (await collectTools({ userId: uid } as Parameters<typeof collectTools>[0])).map(tool => tool.name).filter(name => name.startsWith("app_"));
    const list = async () => (await routes.request("/api/plugins/hosted-apps/apps")).status;
    const { id } = await saveApp(uid, draft);
    await pressApp(uid, id, { action: "more", input: { by: 2 } });
    assert.deepEqual([await names(), await list()], [["app_read", "app_save", "app_schedule"], 200]);
    await setExperimentalAsync(uid, false);
    assert.deepEqual([await names(), await list()], [[], 403]);
    for (let wait = 0; children.size && wait < 200; wait++) await sleep(10);
    assert.equal(children.size, 0, "its VMs are stopped");
    assert.equal(saveTile(uid, id, { by: "assistant", title: "Mine" }).title, "Mine");
    await setExperimentalAsync(uid, true);
    await pressApp(uid, id, { action: "more", input: { by: 1 } });
    assert.equal(text(id), "Count: 3");
    deleteTile(uid, id);
    assert.deepEqual(user(uid).hostedApps, {}, "nothing that was entered stays behind");
  });
});
