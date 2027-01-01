import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { duplexPair } from "node:stream";
import { Hono } from "hono";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { AppError, goBack, listApps, pauseApp, pressApp, readApp, saveApp, viewOf } from "../plugins/hosted-apps/store.ts";
import { GUIDE } from "../plugins/hosted-apps/guide.ts";
import { buildAppTools } from "../plugins/hosted-apps/tools.ts";
import { stopAllApps } from "../plugins/hosted-apps/vm.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { hostedAppsPlugin } from "../plugins/hosted-apps/server.ts";
import { mountPluginRoutes, registerPlugin, setExperimentalAsync, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { collectTools, type ToolContext } from "../server/core/tools.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { deleteTile, readTile, saveTile } from "../server/tiles/store.ts";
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
  await setExperimentalAsync(uid, true);
  await setExtensionEnabledAsync(uid, "hosted-apps", true);
});
after(() => {
  stopAllApps();
  for (const child of children.values()) child.kill("SIGKILL");
  _setBrokerClientForTest(previous);
});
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

  it("is not there while the switch is off, and comes back with its apps", async () => {
    const routes = new Hono();
    mountPluginRoutes(routes);
    const names = async () => (await collectTools({ userId: uid } as Parameters<typeof collectTools>[0])).map(tool => tool.name).filter(name => name.startsWith("app_"));
    const list = async () => (await routes.request("/api/plugins/hosted-apps/apps")).status;
    const { id } = await saveApp(uid, draft);
    await pressApp(uid, id, { action: "more", input: { by: 2 } });
    assert.deepEqual([await names(), await list()], [["app_read", "app_save"], 200]);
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
