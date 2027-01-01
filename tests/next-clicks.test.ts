import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Beveridge, lexical, prompt } from "../server/next-clicks/beveridge.mjs";
import { Hints } from "../plugins/next-clicks/hints.ts";
import { type Click, ClickCount, controlKey, order, placeOf, stats } from "../plugins/next-clicks/rank.ts";
import { nextClicksPlugin } from "../plugins/next-clicks/server.ts";
import { forgetClicks, keepClick, recordedClicks, saveClicks } from "../server/store/next-clicks.ts";
import { registerPlugin, mountPluginRoutes, setExperimentalAsync, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { DATA_DIR, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { detectProcessSandboxEngine, wrapMlWorkerCommand } from "../server/security/process-sandbox.ts";
import { encodeWorkerFrame } from "../server/workers/worker-frame.mjs";
import { setSealingKey } from "../server/store/sealed.ts";
import { Hono } from "hono";
import { startTestBroker } from "./helpers/broker-harness.ts";

const T0 = 1_760_000_000_000, mail = { bundleId: "test.example.mail", window: "Inbox" };
const click = (clicked: string, at: number, extra: Partial<Click> = {}): Click => ({ ...mail, app: "Mail", at, clicked, visible: [], hint: false, ...extra });
const controls = [["AXButton", "Reply"], ["AXButton", "Archive"], ["AXButton", "Send"], ["AXLink", "Report 12"], ["AXTextField", "Search"]];
const keys = controls.map(([role, label]) => controlKey({ role: role!, label: label! }));
const screen = (id: number) => ({ event: "next_clicks_screen", screen: id, app: "Mail", ...mail, controls, scanMs: 40 });
const press = (id: number, index: number, hint = false) => ({ event: "next_clicks_click", screen: id, index, role: controls[index]![0], label: controls[index]![1], hint });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

describe("next-click ranking", () => {
  it("prefers what followed the last click, and reads numbers in names as the same", () => {
    assert.equal(controlKey({ role: "AXButton", label: "Inbox  (1,204)" }), "Button|Inbox (#)");
    assert.deepEqual(placeOf({ bundleId: "a", window: "Report 12" }), { bundleId: "a", window: "Report #" });
    const count = new ClickCount();
    for (let i = 0; i < 3; i++) {
      count.add(click("Button|Reply", T0 + i * 1000_000));
      count.add(click("Button|Send", T0 + i * 1000_000 + 1000));
    }
    count.add(click("Button|Archive", T0 + 5_000_000));
    count.add(click("Button|Reply", T0 + 5_001_000));
    const after = count.score(mail, keys, T0 + 5_002_000);
    assert.equal(keys[order(keys, after.scores)[0]!], "Button|Send");
    assert.deepEqual(after.seen, [true, true, true, false, false]);
    assert.ok(Math.abs(after.scores.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    const later = count.score(mail, keys, T0 + 50_000_000);
    assert.equal(keys[order(keys, later.scores)[0]!], "Button|Reply");
  });

  it("leaves to the model what was never clicked", () => {
    const count = new ClickCount([click("Button|Reply", T0)]);
    const { scores } = count.score(mail, keys, T0 + 50_000_000, [0.1, 0.1, 0.1, 0.6, 0.1]);
    assert.deepEqual(order(keys, scores).slice(0, 2).map(i => keys[i]), ["Button|Reply", "Link|Report #"]);
    const elsewhere = count.score({ bundleId: "test.example.other", window: "" }, keys, T0, [0.1, 0.1, 0.1, 0.6, 0.1]);
    assert.deepEqual(elsewhere, { scores: [0.1, 0.1, 0.1, 0.6, 0.1], seen: [false, false, false, false, false] });
  });

  it("measures both lists on the same clicks, without the ones made by number", () => {
    const result = stats([
      click("a", T0, { visible: ["a"], countRank: 1, scanMs: 30, rankMs: 1 }), click("b", T0, { visible: ["b"], countRank: 0, blendRank: 3, scanMs: 50, rankMs: 90 }),
      click("c", T0, { visible: ["c"], countRank: 1, blendRank: 1, hint: true }), click("d", T0),
    ]);
    assert.deepEqual(result, {
      recorded: 4, byHint: 1, notListed: 1, count: { clicks: 2, first: 1, top5: 1 }, blend: { clicks: 1, first: 0, top5: 1 },
      countOnSame: { clicks: 1, first: 0, top5: 0 }, scanMs: 50, rankMs: 90,
    });
  });
});

describe("next-click hints", () => {
  it("number nothing in an app that is new, and ask twice before sending", async () => {
    const kept: Click[] = [], shown: [number, { index: number; confirm: boolean }[]][] = [];
    let now = T0;
    const hints = new Hints({ clicks: [], keep: c => { kept.push(c); }, show: (id, picks) => { shown.push([id, picks]); }, model: () => null, now: () => now });
    hints.onEvent(screen(1));
    await settle();
    assert.deepEqual(shown, []);
    hints.onEvent(press(1, 1));
    now += 1000;
    hints.onEvent(screen(2));
    hints.onEvent(press(2, 2));
    now += 1_000_000;
    hints.onEvent(screen(3));
    await settle();
    assert.deepEqual(shown.at(-1), [3, [{ index: 1, confirm: false }, { index: 2, confirm: true }]]);
    hints.onEvent(press(3, 2, true));
    hints.onEvent({ ...press(3, 0), index: -1, label: "Somewhere else" });
    hints.onEvent(press(99, 0));
    assert.deepEqual(kept.map(c => [c.clicked, c.countRank, c.hint, c.visible.length]), [
      ["Button|Archive", 0, false, 5], ["Button|Send", 0, false, 5], ["Button|Send", 2, true, 5], ["Button|Somewhere else", undefined, false, 0],
    ]);
    assert.equal(kept[0]!.scanMs, 40);
    assert.ok(kept[2]!.rankMs !== undefined);
  });

  it("use the model when it is quick, and the count when it is slow or broken", async () => {
    const shown: number[][] = [], states: string[] = [];
    let answer: () => Promise<number[]> = async () => [0.1, 0.1, 0.1, 0.6, 0.1];
    const hints = new Hints({ clicks: [click("Button|Reply", T0)], keep: () => {}, show: (_id, picks) => { shown.push(picks.map(p => p.index)); },
      model: () => async (state, options) => { states.push(state); assert.equal(options[0]!.name, "Reply"); return await answer(); }, now: () => T0 + 1000 });
    hints.onEvent(screen(1));
    await settle();
    assert.deepEqual(shown[0]!.slice(0, 2), [0, 3]);
    assert.equal(states[0], "App: Mail\nWindow: Inbox\nEarlier steps, oldest first:\n- Reply (button)");
    answer = async () => { throw new Error("It stopped."); };
    hints.onEvent(screen(2));
    await settle();
    assert.deepEqual(shown[1], [0]);
    answer = () => new Promise(resolve => setTimeout(resolve, 600, [0, 0, 0, 1, 0]));
    hints.onEvent(screen(3));
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(shown[2], [0]);
  });
});

it("Beveridge gets the prompt and the features it was trained on", async () => {
  const encode = (text: string) => [...text].map(c => c.charCodeAt(0));
  const { ids, question, places } = prompt(encode, "App: Mail", [{ name: "Reply", kind: "button" }]);
  assert.equal(String.fromCharCode(...ids.slice(1, -1)), "[Q1] choice: Which control comes next? [O] Reply: button [STATE] App: Mail");
  const at = ([from, to]: [number, number]) => String.fromCharCode(...ids.slice(from, to));
  assert.deepEqual([at(question), at(places[0]!)], [" Which control comes next?", " Reply: button"]);
  assert.deepEqual(lexical("App: Mail\n- Reply (button)", "Reply to all"), [0, 0.5, 0, 1, 0]);
  class Tensor { constructor(readonly type: string, readonly data: ArrayLike<unknown>, readonly dims: number[]) {} }
  const fed: Record<string, Tensor>[] = [];
  const model = new Beveridge({ run: async (feeds: Record<string, Tensor>) => { fed.push(feeds); return { probabilities: { data: Float32Array.of(0.25, 0.75) } }; } }, encode, Tensor);
  assert.deepEqual(await model.rank("x", [{ name: "A", kind: "b" }, { name: "B", kind: "b" }]), [0.25, 0.75]);
  assert.deepEqual([fed[0]!.options!.dims[0], fed[0]!.lexical!.dims], [2, [2, 5]]);
});

describe("recorded clicks", () => {
  const folder = join(DATA_DIR, "fastforward", "next-clicks");
  it("are written only encrypted, read back, and deleted", t => {
    t.after(() => { forgetClicks(); setSealingKey(null); });
    forgetClicks();
    keepClick(click("Button|Reply", Date.now()));
    saveClicks();
    assert.equal(existsSync(folder), false);
    setSealingKey(Buffer.alloc(32, 7));
    saveClicks();
    const files = readdirSync(folder);
    assert.equal(files.length, 1);
    assert.doesNotMatch(readFileSync(join(folder, files[0]!)).toString("latin1"), /Reply|Mail/);
    assert.equal(recordedClicks().length, 1);
    forgetClicks();
    assert.equal(existsSync(folder), false);
    assert.equal(recordedClicks().length, 0);
  });
});

it("turning the experiment off always turns recording off, and deleting still works", async t => {
  const broker = startTestBroker();
  t.after(broker.close);
  resetUser(LOCAL_USER);
  registerPlugin(nextClicksPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  const call = async (method: string, path: string, body?: object) => {
    const res = await app.request("/api/plugins/next-clicks" + path, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  assert.equal((await call("POST", "/settings", { record: true })).status, 403);
  await setExperimentalAsync(LOCAL_USER, true);
  await setExtensionEnabledAsync(LOCAL_USER, "next-clicks", true);
  assert.equal((await call("GET", "/status")).body.record, false);
  assert.equal((await call("POST", "/settings", { record: "yes" })).status, 400);
  user(LOCAL_USER).pluginSettings["next-clicks"] = { record: true, hints: true };
  await setExperimentalAsync(LOCAL_USER, false);
  assert.equal(user(LOCAL_USER).pluginSettings["next-clicks"]?.record, false);
  assert.equal((await call("DELETE", "/clicks")).status, 200);
});

it("the model's worker can read its own files inside the sandbox", { skip: detectProcessSandboxEngine() === "none" }, async t => {
  const cacheDir = mkdtempSync(join(DATA_DIR, "models-"));
  const { command, args, env } = wrapMlWorkerCommand(JSON.stringify({ cacheDir }), { PATH: process.env.PATH ?? "" }, { workerPath: resolve("server/next-clicks/worker.mjs"), cacheDir });
  const worker = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => worker.kill("SIGKILL"));
  let said = "";
  const done = new Promise<void>(end => {
    worker.on("exit", () => end());
    for (const stream of [worker.stdout, worker.stderr]) stream.on("data", part => { said += String(part); if (said.includes("\"id\":1")) end(); });
  });
  worker.stdin.on("error", () => undefined);
  worker.stdin.write(encodeWorkerFrame({ id: 1, op: "prepare", args: {} }));
  await done;
  assert.match(said, /A model file is missing/);
});
