import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { DesktopSessionManager, type ADResult } from "../plugins/fastforward/core/agent-desktop.ts";
import { desktopTools } from "../plugins/fastforward/desktop-tools.ts";
import { createFastForwardLiveDesktopHooks } from "../plugins/fastforward/live-desktop-hooks.ts";
import { observerBridge } from "../plugins/fastforward/observer-bridge.ts";
import { setHostCapabilities } from "../plugins/fastforward/settings.ts";
import { _setBrokerClientForTest, BrokerClient } from "../server/broker/client.ts";
import type { DesktopBatchStopReason } from "../server/broker/desktop-batch.ts";
import { GEMINI_LIVE_MODEL_ID } from "../server/broker/gemini-live-protocol.ts";
import { buildTabStripOnlyTree } from "../server/desktop/agent-desktop-parse.ts";
import { SELF_TAB_WINDOW_TITLE } from "../server/desktop/guardrails.ts";
import { LIVE_TARGET_NOTICES } from "../server/desktop/window-title.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { modelSelectionKey } from "../server/disclosure/model-transfer.ts";

process.env.NODE_ENV = "test";

const chatId = "chat_live_desktop_fixture";
const indicator = { start: async () => undefined, update: () => undefined, end: () => undefined };
const sheet = { app: "Microsoft Excel", bundle_id: "com.microsoft.Excel", id: "w-101", title: "Sample.xlsx", focused: true };
const chrome = { app: "Google Chrome", bundle_id: "com.google.Chrome", id: "w-102", title: "Sample page", focused: false };
const other = { app: "Notes", bundle_id: "com.apple.Notes", id: "w-103", title: "Unselected document", focused: false };
const ok = (data: Record<string, unknown>): ADResult => ({
  ok: true, data, retrySafe: false, needsFreshSnapshot: false, rawStdout: "",
});
const localContext = () => ({
  userId: LOCAL_USER, locale: "en" as const, getSetting: () => undefined,
  setSetting: () => undefined, notifyCatalogChanged: () => undefined,
});

async function fixture(t: TestContext, selectedApps: string[], brokerVerifiesTargets = false) {
  // Exercise real review, target resolution, command routing and cleanup without IPC or OS input.
  const channel = new PassThrough();
  const client = new BrokerClient(channel);
  const brokerCalls: string[] = [];
  let decline = false;
  t.mock.method(client, "call", async (method: string) => {
    brokerCalls.push(method);
    if (method === "agentDesktop.begin" && decline) throw new Error("Host declined");
    return method === "agentDesktop.begin" ? "0123456789abcdef-11111111-2222-4333-8444-555555555555" : {};
  });
  const prior = _setBrokerClientForTest(client);
  setHostCapabilities({
    paused: false,
    desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: true, physical: true, liveStreaming: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
  });
  const commands: string[][] = [];
  const captures: Array<{ windowId?: string; app?: string; bundleId?: string } | undefined> = [];
  const state = {
    reply: (_args: readonly string[], _stdinText?: string): ADResult | undefined => undefined,
    frame: { app: sheet.app, windowTitle: sheet.title, windowId: sheet.id, bundleId: sheet.bundle_id, jpegBase64: "SAMPLE" },
    completed: 1,
    stoppedReason: "focus_changed" as DesktopBatchStopReason,
    batches: 0,
  };
  const sessions = new DesktopSessionManager({
    liveOnly: true,
    keepaliveMs: 0,
    brokerVerifiesTargets,
    locateBinary: () => "/usr/local/bin/agent-desktop",
    runCommand: async (_bin, args, opts) => {
      commands.push([...args]);
      const custom = state.reply(args, opts?.stdinText);
      if (custom) return custom;
      if (args[0] === "list-windows") return ok({ windows: [sheet, chrome, other], self_apps: ["Safari"] });
      if (args[0] === "snapshot" || args[0] === "find") {
        const win = args.includes(chrome.id) ? chrome : sheet;
        return ok({ app: win.app, window: { id: win.id, title: win.title }, tree: [{ ref_id: "@s1:e1", role: "button", name: "Format" }] });
      }
      return ok({});
    },
    runBatch: async () => {
      state.batches++;
      const steps = [
        { index: 0, action: "scroll" as const, detail: "Scroll down" },
        { index: 1, action: "hover" as const, detail: "Hover" },
      ];
      return {
        ok: state.completed === 2, windowId: sheet.id, app: sheet.app,
        completed: steps.slice(0, state.completed), notRun: steps.slice(state.completed),
        stoppedReason: state.completed === 2 ? "completed" : state.stoppedReason,
        usedFastHelper: true, timings: { totalMs: 1 },
      };
    },
  });
  const hooks = createFastForwardLiveDesktopHooks({
    sessions,
    indicator,
    pluginEnabled: () => true,
    localContext,
    deps: {
      nativeCaptureReady: () => true,
      captureRedacted: async (_maxSide, target) => {
        captures.push(target);
        return state.frame;
      },
    },
  });
  const signal = new AbortController().signal;
  t.after(async () => {
    await hooks.onSessionEnded?.(chatId);
    _setBrokerClientForTest(prior);
    setHostCapabilities();
    channel.destroy();
  });
  await hooks.onSessionStarted?.(chatId, selectedApps, "glive_fixture", signal);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    hooks.reviewAndExecuteTool(chatId, { id: "call-fixture", name, args }, {
      signal, selectedApps, canDispatch: () => true,
    });
  const frame = () => hooks.captureFreshRedactedFrame(chatId, selectedApps, signal);
  return { state, commands, captures, sessions, hooks, call, frame, brokerCalls, declineNext: () => { decline = true; } };
}

it("Live scopes listing, refs, implicit targets and tool arguments even when other desktop grants exist", async (t) => {
  const { call, commands, sessions, state } = await fixture(t, [sheet.app]);
  const list = await call("desktop_list_windows");
  assert.equal(list.ok, true);
  assert.match(list.output, /Sample.xlsx/);
  assert.doesNotMatch(list.output, /Unselected|Notes|Safari|Google Chrome|w-103/);
  assert.ok(commands.some((args) => args.join(" ") === "list-windows --app Microsoft Excel"));
  const count = commands.length;
  const target = { app: other.app, bundleId: other.bundle_id, windowId: other.id };
  sessions.grantReadConsent(chatId, other.app, other.bundle_id);
  sessions.grantFullControlConsent(chatId, `google:${GEMINI_LIVE_MODEL_ID}`);
  sessions.recordRefs(chatId, new Map([
    ["@s2:e5", { role: "button", label: "Other", secure: false, disabled: false, readonly: false }],
  ]), target);
  assert.equal((await call("desktop_snapshot", { window_id: other.id })).ok, false);
  assert.equal((await call("desktop_click", { ref: "@s2:e5" })).ok, false);
  assert.equal((await call("desktop_click", { app: sheet.app, ref: "@s2:e5" })).ok, false);
  assert.equal((await call("desktop_snapshot")).ok, false);
  assert.equal((await call("desktop_switch_app", { app: other.app })).ok, false);
  assert.equal((await call("desktop_screenshot", { window_id: sheet.id })).ok, false);
  assert.equal((await call("desktop_snapshot", { window_id: sheet.id, include_screenshot: true })).ok, false);
  assert.equal((await call("desktop_look")).ok, false, "only the controller can dispatch frame capture");
  assert.equal((await call("run_agent_task", { task: "Test" })).ok, false, "delegation requires its own session grant");
  assert.equal((await call("desktop_act_batch", { window_id: sheet.id, actions: [{ action: "press", keys: "return" }] })).ok, false);
  assert.equal((await call("desktop_act_batch", { window_id: sheet.id, actions: [] })).ok, false);
  assert.equal(state.batches, 0);
  assert.equal(commands.length, count);
  sessions.revokeLiveDesktopConsent(chatId);
  assert.equal((await call("desktop_list_windows")).ok, false);
});

it("Live refuses actions while paused and fails closed after a host downgrade even with a stale Live flag", async (t) => {
  const { hooks, call, commands, captures, frame } = await fixture(t, [sheet.app]);
  const paused = await hooks.reviewAndExecuteTool(chatId, { id: "paused", name: "desktop_list_windows", args: {} }, {
    signal: new AbortController().signal, selectedApps: [sheet.app], canDispatch: () => false,
  });
  assert.equal(paused.ok, false);
  setHostCapabilities({
    paused: false,
    desktop: { enabled: true, readOnly: false, fullControl: false, commitGate: true, physical: true, liveStreaming: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
  });
  assert.equal(hooks.isEnabled(), false);
  assert.equal((await frame()).ok, false);
  assert.equal((await call("desktop_list_windows")).ok, false);
  await assert.rejects(async () => hooks.onSessionStarted?.(chatId, [sheet.app], "glive_fixture"), /Full control/);
  assert.equal(commands.length, 0);
  assert.equal(captures.length, 0);
});

it("Live reuses only the verified target hint and requires a new matching capture every time", async (t) => {
  const { state, commands, captures, frame, sessions } = await fixture(t, [sheet.app]);
  assert.equal((await frame()).ok, true);
  assert.equal((await frame()).ok, true);
  assert.equal(captures.length, 2);
  assert.equal(commands.filter((args) => args[0] === "list-windows").length, 1);
  assert.deepEqual(commands[0], ["list-windows", "--app", sheet.app]);
  state.frame.windowId = other.id;
  assert.deepEqual(await frame(), { ok: false, pauseReason: "redaction_unverified" });
  state.frame.windowId = sheet.id;
  state.frame.bundleId = other.bundle_id;
  assert.deepEqual(await frame(), { ok: false, pauseReason: "redaction_unverified" });
  sessions.revokeLiveDesktopConsent(chatId);
  assert.equal((await frame()).ok, false);
  assert.equal(captures.length, 4);
});

function onHost(t: TestContext, platform: "darwin" | "win32") {
  const before = process.env.UNSWITCH_HOST_PLATFORM;
  process.env.UNSWITCH_HOST_PLATFORM = platform;
  t.after(() => {
    if (before === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
    else process.env.UNSWITCH_HOST_PLATFORM = before;
  });
}

it("Live frames on Windows come only from the launcher's checked capture of a selected window", async (t) => {
  onHost(t, "win32");
  const { state, sessions } = await fixture(t, [sheet.app]);
  for (const method of ["captureWindowScreenshot", "captureRedactedScreenshot"] as const) {
    t.mock.method(observerBridge, method, async () => assert.fail("The Mac helper must not be used"));
  }
  const bundleId = "app:microsoft excel";
  const picture = {
    ok: true as const, jpegBase64: "SAMPLE", app: sheet.app, bundleId: String(sheet.bundle_id), windowId: sheet.id, windowTitle: sheet.title,
    bounds: { x: 0, y: 0, width: 10, height: 10 }, imageWidth: 10, imageHeight: 10, timingsMs: {},
  };
  let reply: typeof picture | { ok: false; errorCode: string } = picture;
  const captured = t.mock.method(sessions, "captureLiveWindow", async () => reply);
  const hooks = createFastForwardLiveDesktopHooks({ sessions, indicator, pluginEnabled: () => true, localContext });
  const frame = () => hooks.captureFreshRedactedFrame(chatId, [sheet.app], new AbortController().signal);

  const shown = await frame();
  assert.ok(shown.ok);
  assert.deepEqual([shown.app, shown.windowTitle, shown.redacted], [sheet.app, sheet.title, true]);
  assert.deepEqual(captured.mock.calls[0]?.arguments.slice(0, 3), [chatId, { windowId: sheet.id, app: sheet.app }, 1280]);

  for (const [errorCode, pauseReason] of [
    ["WINDOW_COVERED", "window_off_space"], ["REDACTION_INCOMPLETE", "redaction_unverified"], ["SECURE_FIELD_CHANGED", "redaction_unverified"],
    ["SCREEN_LOCKED", "unavailable"], ["BLOCKED", "blocked_app"],
  ] as const) {
    reply = { ok: false, errorCode };
    assert.deepEqual(await frame(), { ok: false, pauseReason }, errorCode);
  }
  // A picture of another app's window is dropped.
  reply = { ...picture, bundleId };
  assert.equal((await frame()).ok, false);

  captured.mock.resetCalls();
  state.reply = () => ok({ windows: [] });
  assert.equal((await frame()).ok, false);
  assert.equal(captured.mock.callCount(), 0);
});

it("Live never substitutes a rolling observer frame when the selected app has no visible window", async (t) => {
  onHost(t, "darwin");
  const { state, sessions } = await fixture(t, [sheet.app]);
  state.reply = () => ok({ windows: [] });
  t.mock.getter(observerBridge, "isComputerUseCaptureReady", () => true);
  t.mock.getter(observerBridge, "isObserving", () => true);
  const request = t.mock.method(observerBridge, "captureWindowScreenshot", async () => ({
    ok: false, errorCode: "UNSUPPORTED", message: "No redacted capture",
  }));
  const buffered = t.mock.method(observerBridge, "captureRedactedScreenshot", async () => state.frame);
  const hooks = createFastForwardLiveDesktopHooks({ sessions, indicator, pluginEnabled: () => true, localContext });
  const result = await hooks.captureFreshRedactedFrame(chatId, [sheet.app], new AbortController().signal);
  assert.equal(result.ok, false);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(buffered.mock.callCount(), 0);
});

it("ordinary desktop tools cannot adopt a Live scope even with matching Full Control consent, and restarting drops refs", async (t) => {
  const { sessions, hooks, call } = await fixture(t, [sheet.app]);
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: sheet.id });
  assert.ok(sessions.refInfo(chatId, "@s1:e1"));
  const ordinary = desktopTools(localContext(), sessions).find((spec) => spec.name === "desktop_snapshot");
  assert.ok(ordinary);
  const ctx = {
    chatId, userId: LOCAL_USER, chatTitle: "Example", projectId: null, memoryAllowed: false,
    model: { provider: "fixture", id: "ordinary_model" },
  };
  assert.equal(ordinary.review?.({ window_id: sheet.id }, ctx).outcome, "refuse");
  sessions.grantFullControlConsent(chatId, modelSelectionKey(ctx.model));
  assert.equal(ordinary.review?.({ window_id: sheet.id }, ctx).outcome, "refuse");
  await assert.rejects(async () => ordinary.run({ window_id: sheet.id }, ctx, new AbortController().signal), /Stop Live Desktop/);
  await hooks.onSessionStarted?.(chatId, [sheet.app], "glive_restarted");
  assert.equal(sessions.refInfo(chatId, "@s1:e1"), undefined);
  assert.equal((await call("desktop_snapshot")).ok, false);
  assert.equal((await call("desktop_snapshot", { window_id: sheet.id })).ok, false);
  await hooks.onSessionEnded?.(chatId);
  await assert.rejects(sessions.ensure(chatId), /no longer active/);
});

it("window sharing lists and switches tabs only in the selected browser window, even when another window has focus", async t => {
  const { hooks, sessions, call, frame, state, captures, commands } = await fixture(t, [chrome.app], true);
  const shared = { ...chrome, safe_tabs: [{ ref_id: "@t12345678:e1", name: "Sample calendar" }] };
  const hidden = { ...chrome, id: "w-113", focused: true, title: "Other document",
    safe_tabs: [{ ref_id: "@tabcdef12:e1", name: "Hidden tab" }] };
  state.reply = args => {
    if (args[0] === "list-windows") return ok({ windows: [hidden, shared] });
    if (args[0] === "click") return ok({ tab_switched: true });
  };
  await hooks.onSessionStarted?.(chatId, [chrome.app], "glive_window", undefined, [chrome.id]);
  const list = await call("desktop_list_windows");
  assert.match(list.output, /Sample calendar/);
  assert.doesNotMatch(list.output, /w-113|Other document|Hidden tab|@tabcdef12/);
  assert.equal(hooks.aimCapture?.(chatId, hidden.id), false);
  assert.equal((await call("desktop_snapshot", { window_id: hidden.id })).ok, false);
  assert.equal((await call("desktop_switch_app", { app: chrome.app })).ok, false);
  assert.equal((await call("desktop_click", { ref: hidden.safe_tabs[0]!.ref_id })).ok, false);
  assert.equal(sessions.refInfo(chatId, hidden.safe_tabs[0]!.ref_id), undefined);
  state.frame = { app: shared.app, bundleId: shared.bundle_id, windowTitle: shared.title, windowId: "102", jpegBase64: "SAMPLE" };
  assert.equal((await frame()).ok, true);
  const switched = await call("desktop_click", { ref: shared.safe_tabs[0]!.ref_id });
  assert.ok(switched.ok, switched.output);
  assert.equal(commands.filter(args => args.includes("click")).length, 1);
  assert.equal(commands.some(args => args.includes(hidden.id)), false);
  // Neither a cached target nor a successful native capture can widen the window grant.
  state.frame.windowId = hidden.id;
  assert.equal((await frame()).ok, false);
  assert.ok(captures.length > 0 && captures.every(candidate => candidate?.windowId === shared.id));
  state.reply = args => args[0] === "list-windows" ? ok({ windows: [hidden] }) : undefined;
  const count = captures.length;
  assert.equal((await frame()).ok, false);
  assert.equal(captures.length, count, "never fall back to an app-only capture");
  await assert.rejects(async () => hooks.onSessionStarted?.(chatId, [chrome.app], "glive_empty", undefined, []));
  assert.equal(sessions.hasLiveDesktopConsent(chatId), false);
});

for (const host of ["darwin", "win32"] as const) it(`Live selects non-adjacent Excel cells by ID or exact name without toggling a selection off on ${host}`, async t => {
  onHost(t, host);
  const { call, state, commands } = await fixture(t, [sheet.app], true);
  const win = host === "win32" ? { ...sheet, bundle_id: "app:excel" } : sheet;
  const cells = [
    { name: "A1", value: "3", role: "cell", native_id: "A1", ref_id: "@s1:e1" },
    { name: "B1", value: "4", role: "cell", ref_id: "@s1:e2" },
    { name: "C1", value: "-7", role: "AXCell", ref_id: "@s2:e3" },
  ];
  let selected = false;
  const searches: string[] = [];
  state.reply = args => {
    if (args[0] === "list-windows") return ok({ windows: [win] });
    if (args[0] !== "find") return;
    assert.ok(args.includes("--exact"));
    assert.equal(args[args.indexOf("--window-id") + 1], sheet.id);
    const flag = args.includes("--native-id") ? "--native-id" : "--name";
    const address = args[args.indexOf(flag) + 1];
    searches.push(`${flag} ${address}`);
    const matches = cells.filter(cell => (flag === "--name" ? cell.name : cell.native_id) === address);
    return ok({ matches: selected ? matches.map(cell => ({ ...cell, states: ["selected"] })) : matches, complete: true });
  };
  await call("desktop_list_windows");
  const select = (cell: string, add_to_selection: boolean) => call("desktop_select_cell", { window_id: sheet.id, cell, add_to_selection });
  const first = await select("A1", false);
  assert.equal(first.mutated, true, first.output);
  const next = await select("C1", true);
  assert.equal(next.mutated, true, next.output);
  assert.deepEqual(searches, ["--native-id A1", "--native-id C1", "--name C1"]);
  selected = true;
  const repeat = await select("C1", true);
  assert.equal(repeat.ok, true);
  assert.equal(repeat.mutated, false);
  const inputs = commands.filter(args => args.some(arg => ["click", "mouse-click", "type", "press"].includes(arg)));
  assert.deepEqual(inputs, [["click", "@s1:e1"], ["--headed", "mouse-click", "--ref", "@s2:e3", "--modifiers", host === "win32" ? "ctrl" : "cmd"]]);
});

it("Live never broadens an ambiguous, protected or incomplete Excel search and never targets a value or another workbook", async t => {
  const { call, state, commands } = await fixture(t, [sheet.app], true);
  await call("desktop_list_windows");
  const cell = { role: "cell", name: "B2", ref_id: "@s2:e1" };
  const select = () => call("desktop_select_cell", { window_id: sheet.id, cell: "B2" });
  for (const data of [
    { matches: [cell, { ...cell, ref_id: "@s2:e2" }] }, { matches: [], complete: false }, { matches: [], truncated: true },
    { matches: [{ ...cell, states: ["disabled"] }] }, { matches: [{ ...cell, states: ["protected"] }] },
    { matches: [{ ...cell, subtree_truncated: true }] }, { matches: [{ ...cell, native_id: "B20" }] },
  ]) {
    state.reply = args => args[0] === "find" ? ok(data) : undefined;
    assert.equal((await select()).issue, "cellNotFound");
  }
  assert.ok(!commands.some(args => args[0] === "find" && args.includes("--name")));
  for (const data of [
    { matches: [{ ...cell, name: "B20", value: "B2" }] }, { matches: [{ ...cell, value: "B2" }] },
    { matches: [{ ...cell, native_id: "C4" }] },
    { matches: [cell], complete: false }, { matches: [cell, { ...cell, ref_id: "@s2:e2" }] },
  ]) {
    state.reply = args => args[0] === "find" ? ok(args.includes("--native-id") ? { matches: [], complete: true } : data) : undefined;
    assert.equal((await select()).issue, "cellNotFound");
  }
  state.reply = args => args[0] === "find" ? ok(args.includes("--native-id")
    ? { matches: [], complete: true } : { matches: [cell], window: { id: sheet.id, title: "Other.xlsx" } }) : undefined;
  assert.equal((await select()).issue, "changed");
  assert.ok(!commands.some(args => args.some(arg => ["click", "mouse-click", "type", "press"].includes(arg))));
});

it("Live identifies an unverifiable click separately from a prohibited commit and never retries through pointer input", async t => {
  const { call, state, commands } = await fixture(t, [sheet.app], true);
  const code = "LIVE_CONTROL_UNVERIFIED";
  state.reply = args => args.includes("click")
    ? { ...ok({}), ok: false, retrySafe: true, errorCode: code, error: { code, message: "Fixture" } } : undefined;
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: sheet.id });
  const result = await call("desktop_click", { ref: "@s1:e1" });
  assert.equal(result.issue, "unverifiedControl");
  assert.equal(result.mutated, false);
  assert.match(result.output, /Do not retry/);
  assert.equal(commands.filter(args => args.includes("click") || args.includes("mouse-click")).length, 1);
});

it("Live tells the user to finish a blocked commit manually and never retries it through pointer input", async t => {
  const { call, state, commands } = await fixture(t, [sheet.app], true);
  state.reply = args => args.includes("click")
    ? { ...ok({}), ok: false, retrySafe: true, errorCode: "LIVE_COMMIT_BLOCKED", error: { code: "LIVE_COMMIT_BLOCKED", message: "Fixture" } }
    : undefined;
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: sheet.id });
  const result = await call("desktop_click", { ref: "@s1:e1" });
  assert.equal(result.issue, "commit");
  assert.match(result.output, /manually.*Do not retry/);
  assert.equal(commands.filter(args => args.includes("click")).length, 1);
});

it("Live follows the inspected window and skips all post-action captures while preserving focus checks", async (t) => {
  const { call, captures, commands, state, frame, sessions } = await fixture(t, [sheet.app, chrome.app]);
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: chrome.id });
  state.frame = { app: chrome.app, windowTitle: chrome.title, windowId: chrome.id, bundleId: chrome.bundle_id, jpegBase64: "PAGE" };
  const count = commands.length;
  assert.equal((await frame()).ok, true);
  assert.equal(commands.length, count);
  assert.equal(captures[0]?.windowId, chrome.id);
  assert.equal((await call("desktop_find", { window_id: sheet.id, role: "button" })).ok, true);
  const clicked = await call("desktop_click", { ref: "@s1:e1" });
  assert.equal(clicked.mutated, true);
  assert.match(clicked.output, /fresh Live frame/);
  assert.equal(captures.length, 1);
  assert.equal(sessions.hasReadConsent(chatId, sheet.app), false);
  assert.equal(sessions.hasSessionActionConsent(chatId, sheet.app), false);
  commands.length = 0;
  assert.equal((await call("desktop_press", { window_id: sheet.id, keys: "tab" })).mutated, true);
  assert.ok(commands.some((args) => args.includes("list-windows") && args.includes(sheet.id)));
  assert.ok(commands.every((args) => !args.includes("focus-window")));
  assert.equal(captures.length, 1);
});

it("Live reports partial progress and stops without generating intermediate images", async (t) => {
  const { state, call, captures } = await fixture(t, [sheet.app]);
  await call("desktop_list_windows");
  const batch = () => call("desktop_act_batch", {
    window_id: sheet.id,
    actions: [{ action: "scroll", direction: "down", x: 0.5, y: 0.5, amount: 2 }, { action: "hover", x: 0.4, y: 0.3 }],
  });
  const partial = await batch();
  assert.equal(partial.ok, false);
  assert.equal(partial.mutated, true);
  assert.match(partial.output, /focus_changed.*1\/2/);
  assert.match(partial.output, /Did not run:\s+- #2: Hover/);
  state.stoppedReason = "control_unverified";
  const unverified = await batch();
  assert.equal(unverified.issue, "unverifiedControl");
  assert.equal(unverified.mutated, true);
  assert.match(unverified.output, /control_unverified.*1\/2/);
  state.stoppedReason = "commit_action";
  state.completed = 0;
  const stopped = await batch();
  assert.equal(stopped.issue, "commit");
  assert.equal(stopped.ok, false);
  assert.equal(stopped.mutated, false);
  state.completed = 2;
  const complete = await batch();
  assert.equal(complete.ok, true);
  assert.equal(complete.mutated, true);
  assert.equal(state.batches, 4);
  assert.equal(captures.length, 0);
});

it("Live discovers selected running apps without listed windows and restores only a verified window", async (t) => {
  const { state, call, commands, hooks } = await fixture(t, [sheet.app, chrome.app]);
  state.reply = (args) => {
    if (args[0] === "list-windows") return ok({ windows: args.includes(sheet.app) ? [{ ...sheet, focused: false }] : [chrome] });
    if (args[0] === "list-apps") {
      return ok({ apps: [sheet, other].map((item, i) => ({ pid: i + 10, name: item.app, bundle_id: item.bundle_id, policy: 0 })) });
    }
  };
  const apps = await hooks.listSelectableApps(chatId, new AbortController().signal);
  assert.equal(apps.find((app) => app.app === sheet.app)?.windowCount, 0);
  const list = await call("desktop_list_windows");
  assert.match(list.output, /Running.*minimized.*Microsoft Excel/);
  assert.doesNotMatch(list.output, /Notes|w-101/);
  assert.equal((await call("desktop_snapshot", { window_id: sheet.id })).ok, false);
  assert.equal((await call("desktop_switch_app", { app: sheet.app })).mutated, true);
  assert.ok(commands.some((args) => args.join(" ") === "--headed focus-window --window-id w-101"));
  assert.ok(commands.every((args) => !args.includes("launch")));
});

it("The picker uses one short-lived broker scope and a separate Live scope follows the first action", async (t) => {
  const { state, hooks, sessions, brokerCalls, frame, call } = await fixture(t, [sheet.app], true);
  await hooks.onSessionEnded?.(chatId);
  assert.deepEqual(brokerCalls, ["agentDesktop.begin", "agentDesktop.erase"]);
  brokerCalls.length = 0;
  state.reply = (args) => {
    if (args[0] === "list-apps") return ok({ apps: [{ name: sheet.app, bundle_id: sheet.bundle_id, pid: 10, policy: 0 }] });
    if (args[0] === "list-windows") return ok({ windows: [chrome] });
  };
  const apps = await hooks.listSelectableApps(null);
  assert.deepEqual(apps.map((app) => app.app), [chrome.app, sheet.app]);
  assert.deepEqual(apps[0]?.windows, [{ id: chrome.id, title: chrome.title }]);
  assert.equal(apps[1]?.windows, undefined);
  assert.deepEqual(brokerCalls, ["agentDesktop.begin", "agentDesktop.erase"]);
  state.reply = () => undefined;
  await hooks.onSessionStarted?.(chatId, [sheet.app], "glive_restarted");
  assert.equal(brokerCalls.at(-1), "agentDesktop.begin");
  assert.equal((await frame()).ok, true);
  await sessions.listWindowsQuiet({ chatId, policy: { extraBlocked: [], ownPorts: [] } });
  assert.equal(sessions.activeState.active, false);
  assert.equal((await call("desktop_list_windows")).ok, true);
  assert.equal((await call("desktop_snapshot", { window_id: sheet.id })).ok, true);
  await hooks.onSessionEnded?.(chatId);
  assert.deepEqual(brokerCalls, ["agentDesktop.begin", "agentDesktop.erase", "agentDesktop.begin", "agentDesktop.erase"]);
});

it("A refused broker scope leaves no Live grant and the frame loop cannot reopen it", async (t) => {
  const { hooks, sessions, frame, call, brokerCalls, declineNext, captures } = await fixture(t, [sheet.app], true);
  declineNext();
  await assert.rejects(sessions.startLiveDesktop(chatId, [sheet.app], "glive_declined"), /Host declined/);
  assert.equal(sessions.hasLiveDesktopConsent(chatId), false);
  assert.equal((await frame()).ok, false);
  assert.equal((await call("desktop_list_windows")).ok, false);
  await hooks.onSessionEnded?.(chatId);
  assert.deepEqual(brokerCalls, ["agentDesktop.begin", "agentDesktop.erase", "agentDesktop.begin"]);
  assert.equal(captures.length, 0);
});

it("Live clicks a listed Chrome tab beside Unswitch after a quiet frame refresh, without keyboard access", async (t) => {
  const { call, state, frame, commands, sessions } = await fixture(t, [chrome.app], true);
  const tab = { ref_id: "@t1234abcd:e1", name: "Directory" };
  let active = false;
  state.reply = (args) => {
    if (args[0] === "list-windows") return ok({
      windows: [{ ...chrome, focused: true, self_tab_active: !active, title: active ? tab.name : SELF_TAB_WINDOW_TITLE,
        safe_tabs: [tab, { ref_id: "@t1234abcd:e2", name: "Unswitch" }] }],
      self_apps: [chrome.app],
    });
    if (args[0] === "click") {
      assert.deepEqual(args, ["click", tab.ref_id]);
      active = true;
      return ok({ tab_switched: true });
    }
    if (args[0] === "snapshot") {
      assert.ok(active, "the ref from desktop_list_windows is sufficient to click the tab");
      return ok({ app: chrome.app, window: { id: chrome.id, title: tab.name }, tree: [] });
    }
  };
  const list = await call("desktop_list_windows");
  assert.match(list.output, /Other tabs .*@t1234abcd:e1 "Directory"/);
  assert.doesNotMatch(list.output, /@t1234abcd:e2/);
  assert.equal(sessions.refInfo(chatId, "@t1234abcd:e2"), undefined);
  const shortcut = await call("desktop_press", { window_id: chrome.id, keys: "cmd+2" });
  assert.equal(shortcut.issue, "protected");
  assert.match(shortcut.output, /desktop_list_windows.*desktop_click/);
  const foreign = await call("desktop_click", { app: other.app, ref: tab.ref_id });
  assert.equal(foreign.issue, "unselected");
  await frame();
  assert.equal(commands.filter(args => args[0] === "list-windows").length, 2);
  assert.equal(sessions.refInfo(chatId, tab.ref_id)?.tabLabel, tab.name);
  const clicked = await call("desktop_click", { ref: tab.ref_id });
  assert.ok(clicked.ok, clicked.output);
  assert.equal(clicked.tabSwitch, tab.name);
  assert.equal(sessions.refInfo(chatId, tab.ref_id), undefined);
  assert.equal(commands.filter(args => args[0] === "click").length, 1);
  assert.ok(!commands.some(args => args.includes("press") || args.includes("--headed")));
});

it("Live refreshes the requested Chrome tab after a stale broker ref and never infers missing permissions from a generic refusal", async t => {
  const { call, state, commands } = await fixture(t, [chrome.app, sheet.app], true);
  const ref = "@t12345678:e1";
  const next = "@t87654321:e1";
  state.reply = (args) => {
    if (args[0] === "list-windows") return ok({
      windows: [sheet, { ...chrome, safe_tabs: [{ ref_id: ref, name: "Calendar" }] }],
    });
    if (args[0] === "click" && args[1] === ref) return {
      ...ok({}), ok: false, errorCode: "SPAWN_ERROR", error: { code: "SPAWN_ERROR", message: LIVE_TARGET_NOTICES.changed },
    };
    if (args[0] === "snapshot" && args.includes(chrome.id)) return ok({
      app: chrome.app, window: { id: chrome.id, title: chrome.title },
      safe_tabs: [{ ref_id: next, name: "Calendar" }], tree: [],
    });
    if (args[0] === "click" && args[1] === next) return {
      ...ok({}), ok: false, errorCode: "POLICY_DENIED", error: { code: "POLICY_DENIED", message: "The tab action was blocked." },
    };
  };
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: sheet.id });
  const changed = await call("desktop_click", { ref });
  assert.match(changed.output, /@t87654321:e1 "Calendar"/);
  assert.doesNotMatch(changed.output, /Sample.xlsx/);
  assert.equal(changed.tabAttempt, true);
  assert.equal(changed.issue, "changed");
  assert.equal(commands.filter(args => args[0] === "click").length, 1, "never blindly retry the action");
  const blocked = await call("desktop_click", { ref: next });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.tabAttempt, true);
  assert.equal(blocked.issue, "failed");
  assert.doesNotMatch(blocked.output, /permission|Allow pointer|Settings/i);
  assert.equal(commands.filter(args => args[0] === "click").length, 2);
});

it("Live names physical input only when Chrome needs it and the host has disabled it", async t => {
  const { call, state, commands } = await fixture(t, [chrome.app], true);
  const ref = "@tabcdef12:e1";
  let code = "POLICY_DENIED";
  state.reply = args => {
    if (args[0] === "list-windows") return ok({ windows: [{ ...chrome, safe_tabs: [{ ref_id: ref, name: "Calendar" }] }] });
    if (args[0] === "click") return { ...ok({}), ok: false, errorCode: code, error: { code, message: "Physical control required." } };
  };
  const click = async () => {
    await call("desktop_list_windows");
    return call("desktop_click", { ref });
  };
  assert.equal((await click()).issue, "failed");
  code = "PHYSICAL_INPUT_REQUIRED";
  assert.equal((await click()).issue, "failed");
  setHostCapabilities({
    paused: false,
    desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: true, physical: false, liveStreaming: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
  });
  assert.equal((await click()).issue, "pointer");
  code = "POLICY_DENIED";
  assert.equal((await click()).issue, "failed");
  assert.ok(!commands.some(args => args.includes("--headed")));
});

it("Chrome uses broker-attested tab refs only and retries a tab click only when safe", async (t) => {
  const { state, commands, call, sessions } = await fixture(t, [chrome.app]);
  let protectedTab = true;
  state.reply = (args) => {
    const title = protectedTab ? SELF_TAB_WINDOW_TITLE : chrome.title;
    if (args[0] === "list-windows") {
      return ok({ windows: [{ ...chrome, focused: true, title, self_tab_active: protectedTab }], self_apps: [chrome.app] });
    }
    if (args[0] === "snapshot") return ok({
      app: chrome.app, window: { id: chrome.id, title },
      tree: protectedTab
        ? buildTabStripOnlyTree([{ refId: "@s1:e1", name: "Example" }])
        : [{ ref_id: "@s2:e2", name: "Page choice", role: "radio" }, { ref_id: "@s2:e3", name: "Second tab", role: "radio" }],
      safe_tabs: protectedTab ? [] : [{ ref_id: "@s2:e3", name: "Second tab" }],
    });
    if (args[0] === "click") {
      return { ...ok({}), ok: false, errorCode: "ACTION_NOT_SUPPORTED", retrySafe: protectedTab };
    }
    if (args[0] === "--headed" && args[1] === "click") protectedTab = false;
  };
  await call("desktop_list_windows");
  const snapshot = () => call("desktop_snapshot", { window_id: chrome.id });
  assert.equal((await snapshot()).ok, true);
  assert.equal(sessions.refInfo(chatId, "@s1:e1")?.tabLabel, "Example");
  assert.equal((await call("desktop_press", { window_id: chrome.id, keys: "tab" })).ok, false);
  assert.equal((await call("desktop_click", { ref: "@s1:e1" })).mutated, true);
  assert.equal(protectedTab, false);
  assert.ok(commands.every((args) => !args.includes("focus-window")));
  assert.equal((await snapshot()).ok, true);
  assert.equal(sessions.refInfo(chatId, "@s1:e1"), undefined);
  assert.equal(sessions.refInfo(chatId, "@s2:e2")?.tabLabel, undefined);
  assert.equal(sessions.refInfo(chatId, "@s2:e3")?.tabLabel, "Second tab");
  const failed = await call("desktop_click", { ref: "@s2:e3" });
  assert.equal(failed.ok, false);
  assert.equal(failed.issue, "failed");
  assert.equal(failed.tabAttempt, true);
  assert.equal(sessions.refInfo(chatId, "@s2:e3"), undefined);
  assert.equal(commands.filter((args) => args[0] === "--headed" && args[1] === "click").length, 1);
});

it("Live reads Chrome tab A, invalidates its refs, and fills tab B semantically beside a protected tab", async (t) => {
  onHost(t, "darwin");
  const { state, sessions, call, commands, captures } = await fixture(t, [chrome.app], true);
  const window_id = chrome.id;
  const source = "Directory";
  const destination = "Registration form";
  const values = { first: "Alex", email: "alex@example.test" };
  let active = source;
  const typed: Record<string, string> = {};
  state.reply = (args, stdin) => {
    const title = active + " - Google Chrome";
    if (args[0] === "list-windows") return ok({ windows: [{ ...chrome, title, focused: true }] });
    if (args[0] === "snapshot") {
      const fromSource = active === source;
      if (fromSource) assert.ok(!args.includes("-i"), "source snapshot must include static text");
      const prefix = fromSource ? "@a:" : "@b:";
      const tabs = [
        { ref_id: prefix + "e1", role: "radiobutton", name: source, value: fromSource ? "1" : "0" },
        { ref_id: prefix + "e2", role: "radiobutton", name: destination, value: fromSource ? "0" : "1" },
      ];
      return ok({
        app: chrome.app, bundle_id: chrome.bundle_id, window: { id: window_id, title },
        protected_browser_sibling: true,
        safe_tabs: tabs.map(({ ref_id, name }) => ({ ref_id, name })),
        tree: [
          { role: "tabgroup", children: tabs },
          { role: "webarea", name: active, children: [
            { ref_id: prefix + "e3", role: "textfield", name: "First name", value: fromSource ? values.first : typed.first },
            { ref_id: prefix + "e4", role: fromSource ? "statictext" : "textfield", name: "Email", value: fromSource ? values.email : typed.email },
            { ref_id: prefix + "e5", role: "textfield", name: "Password", states: ["protected"] },
            { ref_id: prefix + "e6", role: "textfield", name: "Phone" },
          ] },
        ],
      });
    }
    if (args[0] === "click" && args[1] === "@a:e2") {
      active = destination;
      return ok({});
    }
    if (args[0] === "set-value") {
      assert.equal(active, destination);
      assert.equal(args[2], "--stdin");
      assert.ok(stdin);
      if (args[1] === "@b:e6") return { ...ok({}), ok: false, errorCode: "ACTION_NOT_SUPPORTED", retrySafe: true };
      assert.ok(args[1] === "@b:e3" || args[1] === "@b:e4");
      typed[args[1] === "@b:e3" ? "first" : "email"] = stdin;
      return ok({});
    }
  };
  await call("desktop_list_windows");
  const snapshot = () => call("desktop_snapshot", { window_id });
  const fill = (ref: string, text: string) => call("desktop_type", { window_id, ref, text });
  const before = await call("desktop_snapshot", { window_id, include_all: true });
  assert.match(before.output, /Browser tabs .*@a:e2 "Registration form"/);
  assert.match(before.output, /alex@example.test/);
  assert.equal(sessions.refInfo(chatId, "@a:e3")?.windowTitle, "Directory - Google Chrome");
  const result = await call("desktop_click", { ref: "@a:e2", window_id });
  assert.equal(result.mutated, true);
  assert.equal(result.tabSwitch, destination);
  assert.doesNotMatch(result.summary, /Registration form/);
  assert.match(result.output, /@b:e3 textfield "First name"/, "the new page comes back with the click");
  assert.equal(sessions.refInfo(chatId, "@a:e2"), undefined);
  assert.equal(sessions.refInfo(chatId, "@a:e3"), undefined);
  const expired = await fill("@a:e3", values.first);
  assert.equal(expired.ok, false);
  assert.equal(expired.targetChanged, true);
  assert.equal(expired.mutated, false);
  assert.match(expired.output, /nothing was done[\s\S]*@b:e3 textfield "First name"/);
  assert.deepEqual(typed, {});
  const after = await snapshot();
  assert.match(after.output, /Registration form - Google Chrome/);
  assert.equal(sessions.refInfo(chatId, "@b:e3")?.windowTitle, "Registration form - Google Chrome");
  assert.equal((await fill("@b:e3", values.first)).ok, true);
  assert.equal((await fill("@b:e4", values.email)).ok, true);
  assert.deepEqual(typed, values);
  assert.equal((await fill("@b:e5", "blocked")).ok, false);
  await call("desktop_list_windows");
  for (const keys of ["cmd+c", "cmd+v", "cmd+2", "tab"]) {
    assert.equal((await call("desktop_press", { window_id, keys })).ok, false);
  }
  await assert.rejects(fill("@b:e6", "sample"), /ACTION_NOT_SUPPORTED/);
  const verified = await snapshot();
  assert.match(verified.output, /@b:e3 .*value="Alex"/);
  assert.match(verified.output, /@b:e4 .*value="alex@example.test"/);
  active = source;
  await call("desktop_list_windows");
  assert.equal((await fill("@b:e4", "other@example.test")).ok, false);
  assert.deepEqual(typed, values);
  assert.ok(commands.every((args) => !args.includes("--headed") && !args.includes("type") && !args.includes("press")));
  assert.equal(captures.length, 0);
});

it("Live on Windows presses Enter in a browser window beside Unswitch, but never in the Unswitch window", async (t) => {
  onHost(t, "win32");
  const { state, call, commands } = await fixture(t, [chrome.app], true);
  const own = { ...chrome, id: "w-104", title: "Unswitch", focused: false };
  let title = chrome.title;
  state.reply = (args) => args[0] === "list-windows"
    ? ok({ windows: [{ ...chrome, title, focused: true }, own].filter((win) => !args.includes("--window-id") || args.includes(win.id)) })
    : args[0] === "snapshot"
      ? ok({ app: chrome.app, window: { id: chrome.id, title }, protected_browser_sibling: true,
          tree: [{ ref_id: "@a:e1", role: "textfield", name: "Address and search bar" }] })
      : undefined;
  const pressed = () => commands.filter((args) => args.includes("press")).map((args) => args.join(" "));
  const enter = (window_id: string) => call("desktop_press", { window_id, keys: "return" });
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: chrome.id });
  assert.equal((await call("desktop_type", { window_id: chrome.id, ref: "@a:e1", text: "sample search" })).ok, true);
  const result = await enter(chrome.id);
  assert.equal(result.ok, true, result.output);
  assert.deepEqual(pressed(), [`press return --window-id ${chrome.id}`]);

  assert.equal((await enter(own.id)).ok, false);
  title = "Unswitch";
  await call("desktop_list_windows");
  assert.equal((await enter(chrome.id)).ok, false);
  assert.equal(pressed().length, 1);
});

it("Live fills several fields in one call, checks every field first and says exactly where it stopped", async (t) => {
  onHost(t, "darwin");
  const { state, sessions, hooks, call, commands } = await fixture(t, [sheet.app, chrome.app]);
  const typed: string[] = [];
  let fail: Record<string, ADResult> = {};
  state.reply = (args, stdin) => {
    if (args[0] === "snapshot") {
      const win = args.includes(chrome.id) ? chrome : sheet;
      const prefix = win === chrome ? "@c1:" : "@x1:";
      return ok({ app: win.app, window: { id: win.id, title: win.title }, tree: [
        { ref_id: prefix + "e1", role: "textfield", name: "First name" },
        { ref_id: prefix + "e2", role: "textfield", name: "Last name" },
        { ref_id: prefix + "e3", role: "textfield", name: "Email" },
        { ref_id: prefix + "e4", role: "textfield", name: "Secret", states: ["secure"] },
      ] });
    }
    if (args[0] === "set-value") {
      const failure = fail[args[1]!];
      if (failure) return failure;
      typed.push(`${args[1]}=${stdin}`);
    }
  };
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: sheet.id });
  await call("desktop_snapshot", { window_id: chrome.id });
  const fill = (...refs: string[]) =>
    call("desktop_fill_fields", { window_id: chrome.id, fields: refs.map((ref) => ({ ref, text: "fixture-" + ref.slice(-2) })) });

  const all = await fill("@c1:e1", "@c1:e2", "@c1:e3");
  assert.equal(all.ok, true);
  assert.equal(all.mutated, true);
  assert.deepEqual(typed, ["@c1:e1=fixture-e1", "@c1:e2=fixture-e2", "@c1:e3=fixture-e3"]);
  assert.match(all.output, /"First name", "Last name", "Email"/);
  assert.doesNotMatch(all.output + all.summary, /fixture-/, "entered text is never echoed");

  typed.length = 0;
  for (const refs of [["@c1:e1", "@c1:e4"], ["@c1:e1", "@x1:e2"]]) {
    const refused = await fill(...refs);
    assert.equal(refused.ok, false);
    assert.equal(refused.mutated ?? false, false);
    assert.match(refused.output, /Nothing was filled/);
  }
  assert.deepEqual(typed, [], "one refused field stops the whole form before it starts");

  fail = { "@c1:e2": { ...ok({}), ok: false, errorCode: "ACTION_FAILED", retrySafe: false } };
  const partial = await fill("@c1:e1", "@c1:e2", "@c1:e3");
  assert.equal(partial.ok, false);
  assert.equal(partial.mutated, true);
  assert.deepEqual(typed, ["@c1:e1=fixture-e1"]);
  assert.match(partial.output, /Stopped at "Last name"[\s\S]*Filled: "First name"\.[\s\S]*Check "Last name"[\s\S]*Not attempted: "Email"/);

  assert.equal(partial.summary, 'Filled 1 of 3 fields: "First name". Check "Last name".');

  typed.length = 0;
  fail = {};
  const interrupted = new AbortController();
  const reply = state.reply;
  state.reply = (args, stdin) => {
    const result = reply(args, stdin);
    if (args[0] === "set-value") interrupted.abort(new Error("Fixture interruption"));
    return result;
  };
  const stopped = await hooks.reviewAndExecuteTool(chatId, {
    id: "call-interrupted", name: "desktop_fill_fields",
    args: { window_id: chrome.id, fields: ["@c1:e1", "@c1:e2"].map((ref) => ({ ref, text: "fixture" })) },
  }, { signal: interrupted.signal, selectedApps: [sheet.app, chrome.app], canDispatch: () => true });
  state.reply = reply;
  assert.equal(stopped.mutated, true);
  assert.equal(typed.length, 1, "nothing is typed after an interruption");
  assert.equal(stopped.summary, 'Filled 1 of 2 fields: "First name". Check "Last name".');

  const before = commands.length;
  sessions.recordRefs(chatId, new Map(), { app: chrome.app, bundleId: chrome.bundle_id, windowId: chrome.id });
  const expired = await fill("@gone:e1");
  assert.equal(expired.targetChanged, true);
  assert.match(expired.output, /@c1:e1 textfield "First name"/);
  assert.ok(commands.slice(before).every((args) => args[0] !== "set-value"));
});

it("Live returns the current page when the window moved on, and never hides input that was already sent", async (t) => {
  const { state, call, sessions } = await fixture(t, [sheet.app]);
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: sheet.id });
  const notice = (message: string): ADResult => ({ ...ok({}), ok: false, errorCode: "REFUSED", error: { code: "REFUSED", message } });
  let reply: ADResult | undefined = notice(LIVE_TARGET_NOTICES.changed);
  state.reply = (args) => (args[0] === "click" ? reply : undefined);
  const moved = await call("desktop_click", { ref: "@s1:e1" });
  assert.equal(moved.ok, false);
  assert.equal(moved.targetChanged, true);
  assert.equal(moved.mutated, false);
  assert.match(moved.output, /window changed first, so nothing was done[\s\S]*@s1:e1 button "Format"/);

  reply = notice(LIVE_TARGET_NOTICES.unfocused);
  const behind = await call("desktop_click", { ref: "@s1:e1" });
  assert.equal(behind.targetChanged, true);
  assert.match(behind.output, /desktop_switch_app/);
  assert.doesNotMatch(behind.output, /Format/);

  reply = notice("The helper stopped.");
  await assert.rejects(call("desktop_click", { ref: "@s1:e1" }), /helper stopped/, "an ordinary failure is still a failure");

  reply = undefined;
  t.mock.method(sessions, "liveActionState", async () => ({
    title: "Sample.xlsx", focused: true, dialogOpen: true, passwordFocused: false, field: { role: "AXTextField", label: "Name Box" },
  }));
  const clicked = await call("desktop_click", { ref: "@s1:e1" });
  assert.equal(clicked.mutated, true);
  assert.match(clicked.output, /Window now: "Sample.xlsx"\. A dialog is open in it\. Focus: textfield "Name Box"/);
  t.mock.method(sessions, "liveActionState", async () => { throw new Error("state unavailable"); });
  const unknown = await call("desktop_click", { ref: "@s1:e1" });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.mutated, true);
  assert.match(unknown.output, /fresh Live frame/);
});

it("Live shows the window the user was last in, not the first app in the list", async (t) => {
  const { state, hooks, frame, captures, call } = await fixture(t, [sheet.app, chrome.app]);
  let front: string | undefined = chrome.id;
  state.reply = (args) => args[0] === "list-windows"
    ? ok({ windows: [sheet, chrome, other].map((win) => ({ ...win, focused: win.id === front })) })
    : undefined;
  state.frame = { app: chrome.app, windowTitle: chrome.title, windowId: chrome.id, bundleId: chrome.bundle_id, jpegBase64: "PAGE" };
  const shown = await frame();
  assert.ok(shown.ok && shown.inFront === true);
  assert.equal(captures.at(-1)?.windowId, chrome.id);
  for (front of [undefined, other.id]) {
    assert.equal(hooks.aimCapture?.(chatId), true);
    const behind = await frame();
    assert.ok(behind.ok && behind.inFront === false);
    assert.equal(captures.at(-1)?.windowId, chrome.id, "Unswitch or another app in front keeps the user's last selected window");
  }
  await call("desktop_list_windows");
  assert.equal(hooks.aimCapture?.(chatId, other.id), false, "an unselected window cannot be aimed at");
  assert.equal(hooks.aimCapture?.(chatId, sheet.id), true);
  state.frame = { app: sheet.app, windowTitle: sheet.title, windowId: sheet.id, bundleId: sheet.bundle_id, jpegBase64: "SHEET" };
  const aimed = await frame();
  assert.ok(aimed.ok && aimed.inFront === undefined);
  assert.equal(captures.at(-1)?.windowId, sheet.id);
});

it("Live gives each spoken instruction its own action allowance", async (t) => {
  const { hooks, call, sessions } = await fixture(t, [sheet.app]);
  await call("desktop_list_windows");
  await call("desktop_snapshot", { window_id: sheet.id });
  await call("desktop_type", { ref: "@s1:e1", text: "fixture" });
  assert.ok(sessions.turnStepCount(chatId) > 0);
  hooks.onInstruction?.(chatId);
  assert.equal(sessions.turnStepCount(chatId), 0);
});

it("Live falls through from an uncapturable or Unswitch-only first selected app to the next selected app, and survives busy window inventory", async (t) => {
  const { sessions, hooks } = await fixture(t, [chrome.app, sheet.app]);
  const tried: Array<{ app?: string; windowId?: string }> = [];
  let listMode: "offspace-chrome" | "self-only-chrome" | "busy-error" = "offspace-chrome";
  const customSessions = new DesktopSessionManager({
    keepaliveMs: 0,
    brokerVerifiesTargets: false,
    locateBinary: () => "/usr/local/bin/agent-desktop",
    runCommand: async (_bin, args) => {
      if (args[0] === "list-windows") {
        if (listMode === "busy-error") throw new Error("Desktop inventory is busy.");
        if (listMode === "self-only-chrome") {
          return ok({
            windows: [
              { ...chrome, title: SELF_TAB_WINDOW_TITLE, focused: true, self_tab_active: true },
              { ...sheet, focused: false },
            ],
          });
        }
        return ok({
          windows: [
            { ...chrome, focused: false },
            { ...sheet, focused: false },
          ],
        });
      }
      return ok({});
    },
  });
  const customHooks = createFastForwardLiveDesktopHooks({
    sessions: customSessions,
    indicator,
    pluginEnabled: () => true,
    localContext,
    deps: {
      nativeCaptureReady: () => true,
      captureRedacted: async (_maxSide, target) => {
        tried.push({ app: target?.app, windowId: target?.windowId });
        if (target?.app === chrome.app) {
          return { errorCode: "WINDOW_OFF_SPACE", message: "Chrome is on another Space." };
        }
        return { app: sheet.app, windowTitle: sheet.title, windowId: sheet.id, bundleId: sheet.bundle_id, jpegBase64: "EXCEL_OK" };
      },
    },
  });
  await customHooks.onSessionStarted?.(chatId, [chrome.app, sheet.app], "glive_fixture");
  t.after(() => customHooks.onSessionEnded?.(chatId));

  // 1) Chrome listed first in z-order fails WINDOW_OFF_SPACE -> immediately falls through to Excel in the same capture cycle.
  const f1 = await customHooks.captureFreshRedactedFrame(chatId, [chrome.app, sheet.app], new AbortController().signal);
  assert.equal(f1.ok, true);
  if (f1.ok) assert.equal(f1.app, sheet.app);
  assert.deepEqual(tried.map((x) => x.app), [chrome.app, sheet.app]);

  // 2) Chrome only hosts Unswitch (self_tab_active) -> skips Chrome and captures Excel directly.
  tried.length = 0;
  customHooks.aimCapture?.(chatId);
  listMode = "self-only-chrome";
  const f2 = await customHooks.captureFreshRedactedFrame(chatId, [chrome.app, sheet.app], new AbortController().signal);
  assert.equal(f2.ok, true);
  if (f2.ok) assert.equal(f2.app, sheet.app);
  assert.deepEqual(tried.map((x) => x.app), [sheet.app]);

  // 3) Transient list-windows throw ("Desktop inventory is busy.") falls back to app-level selected apps instead of failing with redaction_unverified.
  tried.length = 0;
  customHooks.aimCapture?.(chatId);
  listMode = "busy-error";
  const f3 = await customHooks.captureFreshRedactedFrame(chatId, [chrome.app, sheet.app], new AbortController().signal);
  assert.equal(f3.ok, true);
  if (f3.ok) assert.equal(f3.app, sheet.app);
  assert.deepEqual(tried.map((x) => x.app), [chrome.app, sheet.app]);
  assert.ok(sessions && hooks);
});

it("Live on Windows types at a point when no control is listed, and says what it did if it stops after the click", async (t) => {
  onHost(t, "win32");
  const { state, call, commands } = await fixture(t, [sheet.app]);
  let failure: ADResult | undefined;
  const texts: (string | undefined)[] = [];
  state.reply = (args, stdin) => {
    if (args[0] === "list-windows") return ok({ windows: [{ ...sheet, focused: true }] });
    if (args[0] === "find") return ok({ app: sheet.app, matches: [] });
    if (!args.includes("type-text")) return;
    texts.push(stdin);
    return failure;
  };
  await call("desktop_list_windows");
  const missing = await call("desktop_find", { window_id: sheet.id, role: "textfield" });
  assert.match(missing.output, /If you can see it, use its x and y/);
  assert.equal(commands.filter((args) => args[0] === "find").length, 2, "a page may describe its controls only from the second time it is asked");

  const input = () => commands.splice(0).filter((args) => args.includes("mouse-click") || args.includes("type-text")).map((args) => args.join(" "));
  input();
  const typed = await call("desktop_type", { window_id: sheet.id, x: 0.5, y: 0.92, text: "fixture text" });
  assert.equal(typed.ok, true, typed.output);
  assert.equal(typed.mutated, true);
  assert.deepEqual(input(), [`--headed mouse-click --window-id ${sheet.id} --rel-xy 0.5,0.92`, `--headed type-text --window-id ${sheet.id} --stdin`]);
  assert.deepEqual(texts, ["fixture text"]);
  assert.doesNotMatch(typed.output + typed.summary, /fixture text/);

  assert.equal((await call("desktop_type", { window_id: sheet.id, text: "fixture text" })).ok, true);
  assert.deepEqual(input(), [`--headed type-text --window-id ${sheet.id} --stdin`]);

  failure = { ...ok({}), ok: false, errorCode: "BLOCKED_ACTION", error: { code: "BLOCKED_ACTION", message: "Refused typing into a password or secure field." } };
  const refused = await call("desktop_type", { window_id: sheet.id, x: 0.5, y: 0.92, text: "fixture text" });
  assert.equal(refused.ok, false);
  assert.equal(refused.mutated, true);
  assert.match(refused.output, /password or secure field/);
  assert.equal((await call("desktop_type", { window_id: other.id, x: 0.5, y: 0.5, text: "fixture text" })).ok, false);
});
