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

test("Windows launcher checks firewall and inherited pipes and assigns the restricted helper before resuming", () => {
  const source = (name: string) => fs.readFileSync(new URL("../packaging/windows/" + name, import.meta.url), "utf8");
  const runner = source("launcher/AgentDesktopRunner.cs");
  assert.match(runner, /StartDesktopRestricted\(psi, tracked, input, output, errors\)/);
  assert.match(runner, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE \| 0x8/);
  assert.match(runner, /ActiveProcessLimit = 1;/);
  const start = source("launcher/RestrictedDesktop.cs");
  const ordered = [
    "CheckDesktopFirewall(psi.FileName)", "RequireNative(CreateRestrictedToken(token, 1,",
    "new IntPtr[] { si.Input, si.Output, si.Error }", "RequireNative(UpdateProcThreadAttribute(",
    "RequireNative(CreateProcessAsUserW(restricted", "true, 0x08080404", "CreateKillOnCloseJob(tracked.Process)",
    "if (tracked.JobHandle == IntPtr.Zero) throw", "RequireNative(ResumeThread(child.Thread) == 1)",
  ];
  let cursor = -1;
  for (const step of ordered) {
    cursor = start.indexOf(step, cursor + 1);
    assert.notEqual(cursor, -1, step);
  }
  assert.match(start, /!running\) TerminateProcess/);
  for (const property of ["FirewallEnabled", "ApplicationName", "Enabled", "Direction", "Action", "Protocol", "Profiles", "RemoteAddresses", "LocalAddresses"]) {
    assert.ok(start.includes('"' + property + '"'), property);
  }
  const firewall = source("desktop-firewall.ps1");
  assert.match(firewall, /'Inbound','Outbound'/);
  assert.match(firewall, /-Program \$item.FullName -Direction \$direction -Action Block -Profile Any -Enabled True/);
});

const PICTURE = {
  ok: true, jpegBase64: "/9j/2Q==", app: "EXCEL.exe", windowId: "w-4201", pid: 5510, window: "Budget.xlsx - Excel",
  x: 100, y: 100, width: 1000, height: 700, imageWidth: 1000, imageHeight: 700, captureMs: 20,
};
const CONTROL = {
  ok: true, app: "EXCEL.exe", pid: 5510, windowTitle: "Budget.xlsx - Excel", focused: true, dialogOpen: false, defaultButtonLabel: "",
  focusedRole: "AXTextField", focusedIsSecure: false, focusedId: "5510.42", focusedText: "none", focusedLabel: "Message",
};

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
    type: (_text: string): object | Promise<object> => ({ ok: true, app: "EXCEL.exe" }),
    tool: (_args: string[]): { ok: boolean } | undefined => undefined,
    escape: true,
    calls: [] as LauncherCall[],
  };
  const answer = async (op: string, args: Record<string, unknown>): Promise<object> => {
    if (op === "capture_live_window") return launcher.capture();
    if (op === "inspect_live_window") return launcher.inspect();
    if (op === "type_live_text") return launcher.type(String(args.text));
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
  const allow = (blocked: string[] = [], physical = true) => host.setCapabilities(
    { enabled: true, physical, readOnly: false, fullControl: true, commitGate: true, liveStreaming: true, blocked }, undefined, false);
  await allow();
  const state = { live: undefined as { sessionId: string; selectedApps: string[]; paused: boolean; allowCommits?: boolean } | undefined, stopped: [] as string[] };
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
      if (prep.immediateResult) return JSON.parse(prep.immediateResult) as { ok: boolean; error?: { code: string } };
      assert.ok(prep.runRemote, prep.immediateResult);
      const reply = await prep.runRemote(Buffer.alloc(0), signal);
      return JSON.parse(prep.filter ? prep.filter(reply.stdout, reply.code) : reply.stdout) as { ok: boolean; error?: { code: string } };
    } finally {
      prep.finish();
    }
  };
  /** Keystrokes, from the broker's checks to the launcher. A box that takes a new value instead reports the command that sets it. */
  const type = async (desktopScope: string, text: string, at = ["--window-id", "w-4201"]) => {
    const prep = await authority.prepare({
      kind: "computer-use", desktopScope, binaryPath: "agent-desktop", agentDesktopHome: dir, tmpDir: dir, env: {}, args: ["--headed", "type-text", ...at, "--stdin"],
    }, signal);
    try {
      assert.ok(prep.checkStdin && prep.runRemote);
      const gate = await prep.checkStdin(Buffer.from(text), signal);
      if (!gate.ok) return JSON.parse(gate.immediateResult) as { ok: boolean; data?: object; error?: { code: string; message: string } };
      await prep.runRemote(Buffer.from(text), signal);
      return (launcher.calls.at(-1)!.args.args as string[]).join(" ");
    } finally {
      prep.finish();
    }
  };
  return {
    allow, authority, begin, launcher, run, state, type, windows,
    live: (allowCommits?: boolean) => begin({ sessionId: "fixture_live", selectedApps: ["EXCEL.EXE"], paused: false, allowCommits }),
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

test("Windows Live never authorizes detected commits, unverified or secure controls", async (t) => {
  const { begin, click, launcher, live, type } = await setup(t);
  const under = (control: object) => { launcher.inspect = () => ({ ...CONTROL, ...control }); };

  const normal = await live();
  under({ role: "AXButton", label: "Send", isSecure: false, isButtonLike: true, isCanvasLike: false });
  assert.equal((await click(normal))?.error.code, "LIVE_COMMIT_BLOCKED");
  under({ defaultButtonLabel: "Send" });
  const newline = await type(normal, "line\nline");
  assert.ok(typeof newline === "object" && newline.error?.code === "LIVE_COMMIT_BLOCKED");
  assert.equal(launcher.calls.some(call => call.op === "type_live_text"), false);
  under({ role: "AXGroup", label: "", isSecure: false, isButtonLike: false, isCanvasLike: true });
  assert.equal(await click(normal), undefined);
  const scope = await live(true);
  under({ role: "AXButton", label: "Refresh", isSecure: false, isButtonLike: true, isCanvasLike: false });
  assert.equal(await click(scope), undefined);
  const { args } = launcher.calls.findLast((call) => call.op === "inspect_live_window")!;
  assert.deepEqual([args.windowId, args.x, args.y, args.apps], ["w-4201", 600, 450, ["EXCEL"]]);

  under({ role: "AXButton", label: "Send", isSecure: false, isButtonLike: true, isCanvasLike: false });
  assert.equal((await click(scope))?.error.code, "LIVE_COMMIT_BLOCKED");
  for (const label of ["", "  ", "\u200b"]) {
    under({ role: "AXButton", label, isSecure: false, isButtonLike: true, isCanvasLike: false });
    assert.equal((await click(scope))?.error.code, "LIVE_COMMIT_BLOCKED");
  }
  under({ role: "AXRow", label: "Sample search, press Tab then Enter to Remove Suggestion.", isSecure: false, isButtonLike: false, isCanvasLike: false });
  assert.equal((await click(scope))?.error.code, "LIVE_COMMIT_BLOCKED");
  // A prior launcher reported a failed hit test as a canvas with no role or password check.
  for (const control of [
    {}, { isCanvasLike: true },
    { role: "AXUnknown", isCanvasLike: false, isSecure: false, isButtonLike: false },
    { role: "AXButton", label: "Refresh", isButtonLike: true, isCanvasLike: false },
    { role: "AXButton", label: "Refresh", isButtonLike: true, isCanvasLike: false, isSecure: false, pid: 991 },
  ]) {
    under(control);
    await assert.rejects(click(scope), new RegExp(LIVE_TARGET_NOTICES.changed));
  }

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

test("Windows Live refuses keyboard input when focus cannot be verified, including with commit consent", async (t) => {
  const { launcher, live, run } = await setup(t);
  const scope = await live(true);
  const press = (key: string) => run(scope, ["press", key, "--window-id", "w-4201"]);
  launcher.inspect = () => ({ ...CONTROL, focusedIsSecure: true });
  for (const key of ["space", "return", "ctrl+return"]) {
    assert.equal((await press(key)).error?.code, "BLOCKED_ACTION");
  }
  for (const control of [{ focused: false }, { focusedRole: undefined }, { focusedIsSecure: undefined }]) {
    launcher.inspect = () => ({ ...CONTROL, ...control });
    await assert.rejects(press("space"), new RegExp(LIVE_TARGET_NOTICES.changed));
  }
  // A named default button cannot identify some other control with keyboard focus.
  for (const focusedRole of ["AXButton", "AXUnknown"]) {
    launcher.inspect = () => ({ ...CONTROL, focusedRole, focusedLabel: "", defaultButtonLabel: "Send" });
    for (const key of ["space", "return", "ctrl+return"]) {
      assert.equal((await press(key)).error?.code, "LIVE_COMMIT_BLOCKED", key);
    }
  }
  assert.equal(launcher.calls.some(({ args }) => Array.isArray(args.args) && args.args.includes("press")), false);
  launcher.inspect = () => ({ ...CONTROL, focusedRole: "AXButton", focusedLabel: "Send" });
  assert.equal((await press("return")).error?.code, "LIVE_COMMIT_BLOCKED");
});

test("Live Excel Ctrl-click uses the cell's current bounds and stops when its ref expires", async (t) => {
  const { launcher, live, run, windows } = await setup(t);
  const excel = windows[0]!;
  const cell = { ref_id: "@s1:e7", role: "cell", name: "B7" };
  let current = true;
  launcher.tool = ([verb, arg]) => {
    if (verb === "find") return { ok: true, command: verb, data: {
      app: excel.app, window: { id: excel.id, title: excel.title }, matches: [cell],
    } };
    if (verb === "get" && arg === cell.ref_id) return { ok: true, command: verb, data: {
      live: current, bounds: { x: 300, y: 200, width: 60, height: 20 },
    } };
    if (verb === "--headed" && arg === "mouse-click") return { ok: true, command: arg, data: {} };
    return undefined;
  };
  const scope = await live();
  const select = async () => {
    await run(scope, ["find", "--window-id", excel.id, "--role", "cell", "--name", "B7", "--exact"]);
    return run(scope, ["--headed", "mouse-click", "--ref", cell.ref_id, "--modifiers", "ctrl"]);
  };
  assert.equal((await select()).ok, true);
  current = false;
  await assert.rejects(select(), refused);
  const clicks = launcher.calls.filter(c => c.op === "agent_desktop_exec")
    .map(c => c.args.args as string[]).filter(args => args.includes("mouse-click"));
  assert.deepEqual(clicks, [["--headed", "mouse-click", "--xy=330,210", "--modifiers", "ctrl"]]);
});

test("a key press after filling a field on Windows goes to that field", async (t) => {
  const { allow, begin, launcher, live, run, windows } = await setup(t);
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
  await assert.rejects(enter(scope), new RegExp(LIVE_TARGET_NOTICES.changed));
  assert.deepEqual(sent(), [], "a stale inspection must not dispatch a key");
  launcher.inspect = () => ({ ...CONTROL, windowTitle: excel.title });
  await enter(scope);
  assert.deepEqual(sent(), [press()]);

  // agent-desktop has its own names for the bracket keys.
  await enter(scope, "bracketleft");
  assert.deepEqual(sent(), [press("leftbracket")]);

  // The internal focus command must obey the same physical permission as an explicit headed request.
  await allow([], false);
  for (const start of [() => begin(), live]) {
    const session = await start();
    await fill(session);
    await assert.rejects(enter(session), refused);
    assert.deepEqual(sent(), []);
  }
});

test("Live on Windows types at the keyboard focus of a selected window without any control", async (t) => {
  const { allow, begin, launcher, live, state, type, windows } = await setup(t);
  const scope = await live();
  const typed = () => launcher.calls.splice(0).filter((call) => call.op === "type_live_text").map(({ args }) => args);
  const text = "First line\r\nsecond 😀 ".padEnd(400, "x");
  const result = await type(scope, text);
  assert.ok(typeof result === "object" && result.ok, JSON.stringify(result));
  const parts = typed();
  assert.equal(parts.map((part) => part.text).join(""), text.replace("\r\n", "\n"));
  assert.ok(parts.length === 3 && parts.every((part) => String(part.text).length <= 200 && part.windowId === "w-4201" && part.toEnd === false));
  assert.deepEqual(parts[0]!.apps, ["EXCEL"]);
  assert.ok(parts.every(part => part.focusedId === CONTROL.focusedId), "all chunks bind the initial focused control");
  assert.doesNotMatch(JSON.stringify(result), /second|xxx/, "typed text is never echoed");

  // A stop between two parts leaves the rest untyped.
  const session = state.live!;
  launcher.type = () => { state.live = undefined; return { ok: true, app: "EXCEL.exe" }; };
  await assert.rejects(type(scope, text), refused);
  assert.equal(typed().length, 1);
  state.live = session;

  for (const [errorCode, code] of [["SECURE_FIELD", "BLOCKED_ACTION"], ["INPUT_BLOCKED", "ACTION_FAILED"], ["INSPECTION_FAILED", "ACTION_FAILED"]]) {
    launcher.type = () => ({ ok: false, errorCode });
    const failed = await type(scope, "sample");
    assert.ok(typeof failed === "object" && !failed.ok);
    assert.equal(failed.error?.code, code);
    assert.match(failed.error!.message, /Nothing was typed/);
  }
  launcher.type = () => ({ ok: false, errorCode: "WINDOW_MISMATCH" });
  await assert.rejects(type(scope, "sample"), new RegExp(LIVE_TARGET_NOTICES.unfocused));
  launcher.type = (part) => part.startsWith("First") ? { ok: true, app: "EXCEL.exe" } : { ok: false, errorCode: "WINDOW_MISMATCH" };
  const cut = await type(scope, text);
  assert.ok(typeof cut === "object");
  assert.match(cut.error!.message, /About 160 of 399 characters were typed/);

  // Never outside Live, in another app, in a window behind, with control characters or without pointer and keyboard control.
  typed();
  const control = await type(scope, "a\u001b[2J");
  assert.ok(typeof control === "object" && !control.ok);
  await assert.rejects(type(scope, "sample", ["--window-id", "w-77"]), refused);
  windows[0]!.focused = false;
  await assert.rejects(type(scope, "sample"), new RegExp(LIVE_TARGET_NOTICES.unfocused));
  windows[0]!.focused = true;
  const ordinary = await begin();
  await assert.rejects(type(ordinary, "sample"), refused);
  await allow(["app:excel"]);
  await assert.rejects(type(await live(), "sample"));
  assert.deepEqual(typed(), []);
});

test("Live on Windows types into page editors, and sets the value of every other box", async (t) => {
  const { launcher, live, run, type, windows } = await setup(t);
  const excel = windows[0]!;
  let focusError: string | undefined;
  launcher.tool = (args) => {
    const verb = args.find((arg) => !arg.startsWith("--"))!;
    if (verb.startsWith("list-")) return undefined;
    if (verb === "focus" && focusError) return { ok: false, command: verb, error: { code: focusError, message: "gone" } } as { ok: boolean };
    const data = verb === "snapshot"
      ? { app: excel.app, window: { id: excel.id, title: excel.title }, tree: [
          { ref_id: "@s1:e1", role: "textfield", name: "Message" },
          { ref_id: "@s1:e2", role: "textfield", name: "Locked", states: ["readonly"] },
          { ref_id: "@s1:e3", role: "button", name: "Send" },
        ] } : {};
    return { ok: true, command: verb, data } as { ok: boolean };
  };
  const scope = await live();
  await run(scope, ["snapshot", "-i", "--window-id", "w-4201"]);
  const snapshot = launcher.calls.findLast((call) => call.op === "agent_desktop_exec")!.args.args as string[];
  assert.deepEqual(snapshot.slice(-2), ["--max-depth", "50"], "web apps nest their boxes deeper than the tool's default of 10");

  const fill = async (...states: object[]) => {
    launcher.calls.length = 0;
    launcher.inspect = () => ({ ...CONTROL, webWindow: true, focusedRole: "AXTextField", focusedIsSecure: false, ...(states.length > 1 ? states.shift() : states[0]) });
    const result = await type(scope, "sample", ["--ref", "@s1:e1"]);
    return { result, sent: launcher.calls.filter((call) => call.op === "type_live_text").map(({ args }) => args.toEnd) };
  };
  const setValue = "set-value @s1:e1 --stdin";
  for (const ref of ["@s1:e2", "@s1:e3"]) await assert.rejects(type(scope, "sample", ["--ref", ref]), refused);
  let focused = false;
  launcher.inspect = () => {
    const result = { ...CONTROL, defaultButtonLabel: focused ? "Send" : "" };
    focused = true;
    return result;
  };
  const newline = await type(scope, "first\nsecond", ["--ref", "@s1:e1"]);
  assert.ok(typeof newline === "object" && newline.error?.code === "LIVE_COMMIT_BLOCKED");
  assert.equal(launcher.calls.some(call => call.op === "type_live_text"), false);
  assert.deepEqual(await fill({ focusedText: "plain" }), { result: setValue, sent: [] });
  // Even a native field needs a verified writable target before replacing its contents.
  assert.deepEqual(await fill({ webWindow: false, focusedText: "plain" }), { result: setValue, sent: [] });
  assert.equal(launcher.calls.some((call) => (call.args.args as string[] | undefined)?.includes("focus")), true);

  const empty = await fill({ focusedText: "none" });
  assert.deepEqual(empty.sent, [false]);
  // Formatted text may be a whole document, so it is kept. The caret moves only if the user was not already there.
  const kept = await fill({ focusedLabel: "Other", focusedId: "5510.17" }, { focusedText: "rich", focusedLabel: "Message" });
  assert.deepEqual(kept.sent, [true]);
  assert.equal((kept.result as { data: { kept_text: boolean } }).data.kept_text, true);
  assert.deepEqual((await fill({ focusedText: "rich", focusedLabel: "Message" })).sent, [false]);

  const secret = await fill({ focusedIsSecure: true });
  assert.deepEqual(secret.sent, []);
  assert.equal((secret.result as { error: { code: string } }).error.code, "BLOCKED_ACTION");
  const refusedFill = async (...states: object[]) => {
    const { result, sent } = await fill(...states);
    assert.ok(typeof result === "object" && !result.ok);
    assert.deepEqual(sent, []);
    assert.equal(launcher.calls.some(call => (call.args.args as string[] | undefined)?.includes("set-value")), false);
  };
  await refusedFill({ ok: false, errorCode: "INSPECTION_FAILED" });
  await refusedFill({}, { ok: false, errorCode: "INSPECTION_FAILED" });
  await refusedFill({}, { focusedIsSecure: true, focusedText: "plain" });
  await refusedFill({}, { focusedId: undefined, focusedText: "plain" });
  await assert.rejects(fill({}, { focusedLabel: "Other" }), new RegExp(LIVE_TARGET_NOTICES.changed));
  await assert.rejects(fill({}, { focused: false }), new RegExp(LIVE_TARGET_NOTICES.unfocused));
  focusError = "ACTION_NOT_SUPPORTED";
  await refusedFill({ focusedText: "plain" });
  focusError = "STALE_REF";
  await assert.rejects(fill({ focusedText: "none" }), new RegExp(LIVE_TARGET_NOTICES.changed));
});

test("keys reach a Windows browser window that has Unswitch in another window, but not the Unswitch window", async (t) => {
  const { begin, launcher, run, windows } = await setup(t);
  windows.splice(0, windows.length,
    { id: "w-1", pid: 61, app: "chrome.exe", title: "Sample page - Google Chrome", focused: true, bounds: { x: 0, y: 0, width: 800, height: 600 } },
    { id: "w-2", pid: 61, app: "chrome.exe", title: "Unswitch - Google Chrome", focused: false, bounds: { x: 0, y: 0, width: 800, height: 600 } });
  launcher.tool = (args) => args.some((arg) => arg.startsWith("list-")) ? undefined : { ok: true, command: "press", data: {} } as { ok: boolean };
  launcher.inspect = () => ({ ...CONTROL, app: "chrome.exe", pid: 61, windowTitle: windows[0]!.title });
  const ordinary = await begin();
  await assert.rejects(run(ordinary, ["press", "return", "--window-id", "w-1"]), refused);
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
  // Only the Windows launcher can type without a field ref. Both are told to use the mouse before giving up.
  assert.match(windows, /desktop_type with window_id, x, y and text/);
  assert.match(mac, /MISSING CONTROL RULE/);
  assert.doesNotMatch(mac, /desktop_type with window_id|only without ref/);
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
