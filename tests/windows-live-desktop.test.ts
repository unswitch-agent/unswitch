// Live Desktop on Windows, from the broker's grant to the launcher, with a simulated launcher on every OS.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { DesktopAuthority } from "../server/broker/desktop-authority.ts";
import { evaluateDesktopCommit } from "../server/broker/desktop-commit-gate.ts";
import { desktopCommand } from "../server/broker/desktop-command.ts";
import { buildGeminiLiveSetupMessage } from "../server/broker/gemini-live-protocol.ts";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import { BrokerServer } from "../server/broker/service.ts";
import { signWinHostReply, WIN_HOST_PREFIX, WinHostBridge, type WinHostRequestFrame } from "../server/broker/win-host-bridge.ts";
import { LIVE_DESKTOP_FUNCTION_DECLARATIONS } from "../server/desktop/live-stream-tools.ts";
import { LIVE_TARGET_NOTICES } from "../server/desktop/window-title.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";

const PICTURE = {
  ok: true, jpegBase64: "/9j/2Q==", app: "EXCEL.exe", windowId: "w-4201", pid: 5510, window: "Budget.xlsx - Excel",
  x: 100, y: 100, width: 1000, height: 700, imageWidth: 1000, imageHeight: 700, captureMs: 20,
};
const CONTROL = { ok: true, app: "EXCEL.exe", pid: 5510, windowTitle: "Budget.xlsx - Excel", focused: true, dialogOpen: false, defaultButtonLabel: "" };

type LauncherCall = { op: string; args: Record<string, unknown> };

/** A bridge to a simulated launcher that records each signed request and signs its answer. */
function connectLauncher(calls: LauncherCall[], answer: (op: string, args: Record<string, unknown>) => Promise<object>): WinHostBridge {
  const secret = "win-live-fixture-secret-0123456789";
  const [input, output] = [new PassThrough(), new PassThrough()];
  let pending = "";
  output.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines.filter((item) => item.startsWith(WIN_HOST_PREFIX))) {
      const frame = JSON.parse(line.slice(WIN_HOST_PREFIX.length)) as WinHostRequestFrame;
      const args = JSON.parse(frame.body) as Record<string, unknown>;
      calls.push({ op: frame.op, args });
      void answer(frame.op, args).then((reply) => {
        const body = JSON.stringify(reply);
        input.write(JSON.stringify({ type: "reply", id: frame.id, ok: true, body, mac: signWinHostReply(secret, frame.id, true, body) }) + "\n");
      });
    }
  });
  return new WinHostBridge({ secret, input, output });
}

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-win-live-"));
  const windows = [
    { id: "w-4201", pid: 5510, app: "EXCEL.EXE", title: "Budget.xlsx - Excel", focused: true, bounds: { x: 100, y: 100, width: 1000, height: 700 } },
    { id: "w-77", pid: 5511, app: "notepad.exe", title: "Notes", focused: false, bounds: { x: 0, y: 0, width: 400, height: 300 } },
  ];
  const launcher = {
    capture: (): object | Promise<object> => PICTURE,
    inspect: (): object | Promise<object> => CONTROL,
    tool: (_args: string[]): { ok: boolean } | undefined => undefined,
    escape: true,
    calls: [] as LauncherCall[],
  };
  const answer = async (op: string, args: Record<string, unknown>): Promise<object> => {
    if (op === "capture_live_window") return launcher.capture();
    if (op === "inspect_live_window") return launcher.inspect();
    if (op === "escape_watch") return { ready: launcher.escape && args.active === true };
    if (op === "overlay_state") return { rendered: args.active };
    if (op !== "agent_desktop_exec") return { ok: true };
    const tool = launcher.tool(args.args as string[]);
    if (tool) return { code: tool.ok ? 0 : 1, stderrB64: "", stdoutB64: Buffer.from(JSON.stringify(tool)).toString("base64") };
    const verb = (args.args as string[]).find((arg) => arg.startsWith("list-"));
    const data = verb === "list-apps" ? { apps: windows.map(({ pid, app }) => ({ pid, name: app })) } : { windows };
    return { code: 0, stderrB64: "", stdoutB64: Buffer.from(JSON.stringify({ ok: true, command: verb, data })).toString("base64") };
  };
  const bridge = connectLauncher(launcher.calls, answer);
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, (data) => createHash("sha256").update("k:" + data).digest("hex"));
  const allow = (blocked: string[] = []) => host.setCapabilities(
    { enabled: true, physical: true, readOnly: false, fullControl: true, commitGate: true, liveStreaming: true, blocked }, undefined, false);
  await allow();
  const state = { live: undefined as { sessionId: string; selectedApps: string[]; paused: boolean } | undefined, stopped: [] as string[] };
  const authority = new DesktopAuthority(
    host, dir, undefined, undefined, undefined, undefined, bridge, () => true, undefined, { hostPlatform: "win32" },
    () => state.live, (reason) => state.stopped.push(reason),
  );
  t.after(() => {
    bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const begin = (live?: typeof state.live) => {
    state.live = live;
    return authority.begin("fixture_chat", signal, false, live?.sessionId);
  };
  /** One command, from the broker's checks to the launcher and back. */
  const run = async (desktopScope: string, args: string[]) => {
    const prep = await authority.prepare({
      kind: "computer-use", desktopScope, binaryPath: "agent-desktop", agentDesktopHome: dir, tmpDir: dir, env: {}, args,
    }, signal);
    try {
      assert.ok(prep.runRemote, prep.immediateResult);
      const reply = await prep.runRemote(Buffer.alloc(0), signal);
      return JSON.parse(prep.filter ? prep.filter(reply.stdout, reply.code) : reply.stdout) as { ok: boolean };
    } finally {
      prep.finish();
    }
  };
  return {
    allow, authority, begin, launcher, run, state, windows,
    live: () => begin({ sessionId: "fixture_live", selectedApps: ["EXCEL.EXE"], paused: false }),
    capture: (scope: string, over: object = {}) => authority.captureLiveWindow({ scope, windowId: "w-4201", app: "EXCEL.EXE", ...over }, signal),
    click: async (scope: string) => {
      const prep = await authority.prepare({
        kind: "computer-use", desktopScope: scope, binaryPath: "agent-desktop", agentDesktopHome: dir, tmpDir: dir, env: {},
        args: ["--headed", "mouse-click", "--window-id", "w-4201", "--rel-xy", "0.5,0.5"],
      }, signal);
      prep.finish();
      return prep.immediateResult ? JSON.parse(prep.immediateResult) as { error: { code: string; message: string; details?: { targetLabel?: string; reasonCode?: string } } } : undefined;
    },
  };
}

const refused = /target or its permission/;

test("a Live picture is taken only of a selected window, and only while the same grant holds", async (t) => {
  const { allow, authority, begin, capture, launcher, live, state } = await setup(t);
  const scope = await live();
  const shot = await capture(scope);
  assert.ok(shot.ok);
  assert.deepEqual(
    [shot.app, shot.bundleId, shot.windowId, shot.windowTitle, shot.bounds],
    ["EXCEL", "app:excel", "w-4201", PICTURE.window, { x: 100, y: 100, width: 1000, height: 700 }],
  );
  assert.deepEqual(launcher.calls.at(-1)?.args.apps, ["EXCEL"]);

  const before = launcher.calls.length;
  await assert.rejects(capture(scope, { app: "notepad" }), refused);
  await assert.rejects(capture(scope, { windowId: "w-1; calc" }), refused);
  await assert.rejects(capture("not-a-scope"), refused);
  assert.equal(launcher.calls.length, before);

  // The launcher answered for an app that was never selected, or with Unswitch itself.
  launcher.capture = () => ({ ...PICTURE, app: "notepad.exe" });
  await assert.rejects(capture(scope), refused);
  launcher.capture = () => ({ ...PICTURE, window: "Unswitch" });
  assert.deepEqual(await capture(scope), { ok: false, errorCode: "UNSWITCH_WINDOW" });
  launcher.capture = () => ({ ...PICTURE, jpegBase64: undefined });
  assert.deepEqual(await capture(scope), { ok: false, errorCode: "CAPTURE_FAILED" });

  // Pausing or ending Live while the picture is being taken discards it.
  const session = state.live!;
  launcher.capture = () => { state.live = { ...session, paused: true }; return PICTURE; };
  await assert.rejects(capture(scope), refused);
  state.live = session;
  launcher.capture = () => { state.live = undefined; return PICTURE; };
  await assert.rejects(capture(scope), refused);
  state.live = session;
  launcher.capture = async () => { await allow(["app:excel"]); return PICTURE; };
  await assert.rejects(capture(scope));
  await allow();
  launcher.capture = () => PICTURE;

  const ordinary = await begin();
  await assert.rejects(capture(ordinary), refused);
  assert.deepEqual(state.stopped, []);
  const again = await live();
  launcher.capture = () => ({ ok: false, errorCode: "INDICATOR_NOT_VISIBLE" });
  assert.deepEqual(await capture(again), { ok: false, errorCode: "INDICATOR_NOT_VISIBLE" });
  assert.deepEqual(state.stopped, ["indicator_lost"]);
  authority.erase(() => true);
  await assert.rejects(capture(again), refused);
});

test("a Live click on Windows never asks, but stays inside the selected window and out of password fields", async (t) => {
  const { begin, click, launcher, live } = await setup(t);
  const scope = await live();
  const under = (control: object) => { launcher.inspect = () => ({ ...CONTROL, ...control }); };

  under({ role: "AXButton", label: "Refresh", isSecure: false, isButtonLike: true, isCanvasLike: false });
  assert.equal(await click(scope), undefined);
  const { args } = launcher.calls.findLast((call) => call.op === "inspect_live_window")!;
  assert.deepEqual([args.windowId, args.x, args.y, args.apps], ["w-4201", 600, 450, ["EXCEL"]]);

  under({ role: "AXButton", label: "Send", isSecure: false, isButtonLike: true, isCanvasLike: false });
  assert.equal(await click(scope), undefined);
  under({ role: "AXRow", label: "Sample search, press Tab then Enter to Remove Suggestion.", isSecure: false, isButtonLike: false, isCanvasLike: false });
  assert.equal(await click(scope), undefined);
  // The launcher confirmed the window, but could not name the control.
  launcher.inspect = () => CONTROL;
  assert.equal(await click(scope), undefined);

  under({ role: "AXTextField", label: "Password", isSecure: true, isButtonLike: false, isCanvasLike: false });
  assert.equal((await click(scope))?.error.code, "BLOCKED_ACTION");

  for (const errorCode of ["INSPECTION_FAILED", "SCREEN_LOCKED", "WINDOW_NOT_FOUND"]) {
    launcher.inspect = () => ({ ok: false, errorCode });
    await assert.rejects(click(scope), new RegExp(LIVE_TARGET_NOTICES.changed), errorCode);
  }
  launcher.inspect = () => ({ ok: false, errorCode: "WINDOW_MISMATCH" });
  await assert.rejects(click(scope), new RegExp(LIVE_TARGET_NOTICES.unfocused));

  const ordinary = await begin();
  const inspections = () => launcher.calls.filter((call) => call.op === "inspect_live_window").length;
  const count = inspections();
  under({ role: "AXButton", label: "Refresh", isSecure: false, isButtonLike: true, isCanvasLike: false });
  assert.equal((await click(ordinary))?.error.details?.reasonCode, "coordinate_uninspected");
  assert.equal(inspections(), count);
});

test("a key press after filling a field on Windows goes to that field", async (t) => {
  const { begin, launcher, live, run, windows } = await setup(t);
  const excel = windows[0]!;
  const field = { ref_id: "@s1:e1", role: "textfield", name: "Search" };
  let lookup: object[] = [];
  let stale = new Set<string>();
  launcher.tool = (args) => {
    const verb = args.find((arg) => !arg.startsWith("--"))!;
    if (verb.startsWith("list-")) return undefined;
    if (verb === "focus" && stale.has(args.at(-1)!)) return { ok: false, command: verb, error: { code: "STALE_REF", message: "gone" } } as { ok: boolean };
    const data = verb === "snapshot" ? { app: excel.app, window: { id: excel.id, title: excel.title }, tree: [field] }
      : verb === "find" ? { matches: lookup } : {};
    return { ok: true, command: verb, data } as { ok: boolean };
  };
  const sent = () => launcher.calls.splice(0).filter((call) => call.op === "agent_desktop_exec").map((call) => (call.args.args as string[]).join(" "))
    .filter((line) => /focus|press|find/.test(line));
  const focus = "--headed focus @s1:e1";
  const press = (key = "return") => `press ${key} --window-id w-4201 --app EXCEL.EXE`;
  const enter = (scope: string, key = "return") => run(scope, ["press", key, "--window-id", "w-4201"]);
  const fill = async (scope: string) => {
    await run(scope, ["snapshot", "-i", "--window-id", "w-4201"]);
    assert.equal((await run(scope, ["set-value", "@s1:e1", "--stdin"])).ok, true);
    sent();
  };

  for (const start of [() => begin(), live]) {
    const scope = await start();
    await fill(scope);
    assert.equal((await enter(scope)).ok, true);
    assert.deepEqual(sent(), [focus, press()]);
    await enter(scope);
    assert.deepEqual(sent(), [press()], "only the first key after a fill moves the cursor");
  }
  const scope = await live();

  // New text can retire the ref. The same field is found again, or nothing is pressed.
  stale = new Set(["@s1:e1"]);
  lookup = [{ ...field, ref_id: "@s2:e9" }];
  await fill(scope);
  await enter(scope);
  assert.deepEqual(sent(), [focus, "find --role textfield --name Search --exact --limit 2 --window-id w-4201", "--headed focus @s2:e9", press()]);
  for (lookup of [[], [field, { ...field, ref_id: "@s2:e9" }]]) {
    await fill(scope);
    await assert.rejects(enter(scope), new RegExp(LIVE_TARGET_NOTICES.changed));
    assert.equal(sent().some((line) => line.startsWith("press")), false);
  }
  stale.clear();

  // A new document has no filled field.
  await fill(scope);
  excel.title = "Report.xlsx - Excel";
  await enter(scope);
  assert.deepEqual(sent(), [press()]);

  // agent-desktop has its own names for the bracket keys.
  await enter(scope, "bracketleft");
  assert.deepEqual(sent(), [press("leftbracket")]);
});

test("keys reach a Windows browser window that has Unswitch in another window, but not the Unswitch window", async (t) => {
  const { begin, launcher, run, windows } = await setup(t);
  windows.splice(0, windows.length,
    { id: "w-1", pid: 61, app: "chrome.exe", title: "Sample page - Google Chrome", focused: true, bounds: { x: 0, y: 0, width: 800, height: 600 } },
    { id: "w-2", pid: 61, app: "chrome.exe", title: "Unswitch - Google Chrome", focused: false, bounds: { x: 0, y: 0, width: 800, height: 600 } });
  launcher.tool = (args) => args.some((arg) => arg.startsWith("list-")) ? undefined : { ok: true, command: "press", data: {} } as { ok: boolean };
  launcher.inspect = () => ({ ...CONTROL, app: "chrome.exe", pid: 61, windowTitle: windows[0]!.title });
  const scope = await begin({ sessionId: "fixture_live", selectedApps: ["chrome.exe"], paused: false });
  const enter = (id: string) => run(scope, ["press", "return", "--window-id", id]);
  assert.equal((await enter("w-1")).ok, true);
  await assert.rejects(enter("w-2"), refused);
  windows[0]!.focused = false;
  windows[1]!.focused = true;
  await assert.rejects(enter("w-1"));
  assert.equal(launcher.calls.filter((call) => Array.isArray(call.args.args) && call.args.args.includes("press")).length, 1);
});

test("Ctrl with an arrow key works on Windows and stays blocked on a Mac", () => {
  for (const key of ["ctrl+left", "ctrl+shift+right", "ctrl+up"]) {
    assert.equal(desktopCommand(["press", key, "--window-id", "w-1"], "win32").normalizedKey, key);
    assert.throws(() => desktopCommand(["press", key, "--window-id", "w-1"], "darwin"), key);
  }
});

test("the window state after a Live action never describes a password field", async (t) => {
  const { authority, launcher, live } = await setup(t);
  const scope = await live();
  const state = () => authority.liveActionState({ scope, windowId: "w-4201" }, new AbortController().signal);
  launcher.inspect = () => ({ ...CONTROL, focusedRole: "AXTextField", focusedLabel: "Amount", focusedIsSecure: false });
  assert.deepEqual(await state(), {
    title: CONTROL.windowTitle, focused: true, dialogOpen: false, passwordFocused: false, field: { role: "AXTextField", label: "Amount" },
  });
  launcher.inspect = () => ({ ...CONTROL, dialogOpen: true, focusedRole: "AXTextField", focusedLabel: "Password", focusedIsSecure: true });
  assert.deepEqual(await state(), { title: CONTROL.windowTitle, focused: true, dialogOpen: true, passwordFocused: true });
  launcher.inspect = () => ({ ok: false, errorCode: "WINDOW_NOT_FOUND" });
  assert.equal(await state(), null);
});

test("Linux still asks about every coordinate click, even with an inspection", () => {
  const cmd = desktopCommand(["--headed", "mouse-click", "--window-id", "w-1", "--rel-xy", "0.5,0.5"], "linux");
  const inspection = { ok: true, role: "AXButton", label: "Refresh", isButtonLike: true };
  for (const [hostPlatform, outcome] of [["linux", "confirm"], ["win32", "allow"]] as const) {
    assert.equal(evaluateDesktopCommit({ cmd, hostPlatform, inspection, target: { app: "Notes", windowId: "w-1" } }).outcome, outcome);
  }
});

test("Gemini is told to use Ctrl on Windows and is not offered macOS-only batches", () => {
  const message = (windows: boolean) => JSON.stringify(buildGeminiLiveSetupMessage({
    selectedApps: ["EXCEL"], thinkingLevel: "low", functionDeclarations: LIVE_DESKTOP_FUNCTION_DECLARATIONS, windows,
  }));
  const [mac, windows] = [message(false), message(true)];
  assert.match(mac, /desktop_act_batch/);
  assert.match(mac, /\["cmd\\?"\]|\[\\+"cmd\\+"\]/);
  assert.doesNotMatch(windows, /desktop_act_batch/);
  assert.doesNotMatch(windows.replace("Never use cmd or the Windows key", ""), /\bcmd\b/i);
  assert.match(windows, /ctrl\+c/);
});

test("the Windows sharing pill needs a working Esc key and keeps it armed until the pill is gone", async (t) => {
  const { authority, launcher, live } = await setup(t);
  const pill = { active: true, label: "Sharing screen with Google Gemini" };
  const sent = () => launcher.calls.splice(0).map(({ op, args }) => `${op} ${String(args.active)}`);

  launcher.escape = false;
  assert.equal(await authority.setWinLivePill(pill), false);
  assert.equal(sent().includes("overlay_state true"), false);

  launcher.escape = true;
  assert.equal(await authority.setWinLivePill(pill), true);
  assert.deepEqual(sent(), ["escape_watch true", "overlay_state true"]);
  await live();
  authority.erase(() => true);
  assert.equal(sent().includes("escape_watch false"), false, "Esc must outlive the desktop scope while the pill is shown");

  assert.equal(await authority.setWinLivePill({ active: false }), false);
  assert.deepEqual(sent(), ["overlay_state false", "escape_watch false"]);

  // A hide that overtakes an unfinished show would leave the warning up with nothing shared.
  assert.deepEqual(await Promise.all([authority.setWinLivePill(pill), authority.setWinLivePill({ active: false })]), [true, false]);
  assert.deepEqual(sent(), ["escape_watch true", "overlay_state true", "overlay_state false", "escape_watch false"]);
});

test("the Windows sharing pill comes down when the runtime that showed it is gone", { timeout: 20_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-win-live-"));
  const calls: LauncherCall[] = [];
  const broker = new BrokerServer({
    dataDir: dir, vault: new EncryptedVaultStore(dir), winHostBridge: connectLauncher(calls, async () => ({ ok: true })),
    confirmHostPermission: async () => undefined,
  });
  t.after(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const runtime = new PassThrough();
  broker.attach(runtime);
  const hides = () => calls.filter(({ op, args }) => op === "overlay_state" && args.style === "liveDesktop" && args.active === false);
  assert.equal(hides().length, 0);
  runtime.destroy();
  const deadline = Date.now() + 10_000;
  while (!hides().length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(hides().length, 1);
});
