import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { refreshDesktopLocation } from "../plugins/fastforward/core/agent-desktop-cli.ts";
import { buildPreparedPrompt } from "../plugins/fastforward/core/prompt-builder.ts";
import { fastForwardPlugin } from "../plugins/fastforward/server.ts";
import { setHostCapabilities } from "../plugins/fastforward/settings.ts";
import { DesktopAuthority, DesktopEscapeMonitor } from "../server/broker/desktop-authority.ts";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import { registerPlugin } from "../server/core/plugins.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { modelToolResult } from "../server/engine/model-tool-result.ts";
import { decide, onRunCompleted, sendMessage, type RunCompletedInfo } from "../server/engine/run.ts";
import type { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, subscribe, user } from "../server/store/db.ts";
import { approvalPrompt, spokenDecision } from "../src/features/voice/voiceApproval.ts";
import { translate } from "../src/locales/index.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

test("Computer Use requires a live global Escape listener and stops upon listener loss", async t => {
  let reviews = 0, enrollments = 0;
  const broker = startTestBroker({
    confirmHostPermission: async () => { enrollments++; },
    reviewPermissionForTest: async p => {
      assert.equal(p.onceOnly, true);
      reviews++;
      return "once";
    },
  });
  t.after(() => broker.close());
  const listener = {};
  let stops = 0;
  const monitor = new DesktopEscapeMonitor(() => { stops++; });
  t.mock.method(broker.broker, "desktopEscapeReady", () => monitor.ready);
  await broker.client.call("permissions.capabilities", { desktop: { enabled: true, fullControl: true } });
  assert.equal(enrollments, 1);
  const start = () => broker.client.call<string>("agentDesktop.begin", { chatId: "keyboard" });
  monitor.observe(listener, { event: "ready" });
  monitor.observe(listener, { event: "hardware_escape_state", ready: false });
  const isNativeLinux = process.platform === "linux" && !process.env.WSL_DISTRO_NAME && process.env.UNSWITCH_WIN_HOST_BRIDGE !== "1";
  const expectedErr = process.platform === "win32" ? /global Escape key on Windows/ : /Input Monitoring/;
  if (isNativeLinux) {
    // On native Linux without a global Escape listener, Full Control is clamped off and begin() must ask in chat.
    const capsOff = await broker.client.call<{ desktop: { fullControl: boolean } }>("permissions.capabilities", {});
    assert.equal(capsOff.desktop.fullControl, false);
    const before = reviews;
    assert.ok(await start());
    assert.equal(reviews, before + 1);
  } else {
    await assert.rejects(start, expectedErr);
  }
  monitor.observe(listener, { event: "hardware_escape_state", ready: true });
  if (isNativeLinux) {
    const capsOn = await broker.client.call<{ desktop: { fullControl: boolean } }>("permissions.capabilities", {});
    assert.equal(capsOn.desktop.fullControl, true);
    const before = reviews;
    assert.ok(await start());
    assert.equal(reviews, before, "Full Control begin() proceeds without per-session prompt once Escape is ready");
  } else {
    assert.ok(await start());
  }
  assert.equal(enrollments, 1, "session reviews must not reopen host enrollment");
  monitor.observe(listener, { event: "hardware_escape" });
  assert.equal(stops, 1);
  monitor.observe(listener, { event: "hardware_escape_state", ready: false });
  assert.equal(stops, 2);
  if (isNativeLinux) {
    const capsDropped = await broker.client.call<{ desktop: { fullControl: boolean } }>("permissions.capabilities", {});
    assert.equal(capsDropped.desktop.fullControl, false);
  } else {
    await assert.rejects(start, expectedErr);
  }
  monitor.observe(listener, { event: "hardware_escape_state", ready: true });
  monitor.disconnected(listener);
  assert.equal(stops, 3);
  if (isNativeLinux) {
    const capsGone = await broker.client.call<{ desktop: { fullControl: boolean } }>("permissions.capabilities", {});
    assert.equal(capsGone.desktop.fullControl, false);
  } else {
    await assert.rejects(start, expectedErr);
  }
});

test("a sent Fast-Forward prompt can inspect and act on a window when the helper's full app inventory times out", { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-inventory-fixture-"));
  const binary = join(dir, "agent-desktop");
  writeFileSync(binary, `#!/bin/sh
case "$1" in
  list-apps) echo '{"ok":false,"error":{"code":"TIMEOUT"}}'; exit 1 ;;
  list-windows)
    echo '{"ok":true,"data":{"windows":[{"id":"42","app":"Reader","title":"Recipe","bundle_id":"test.reader"},{"id":"43","app":"Unknown","title":"Unverified owner"}]}}' ;;
  snapshot)
    label="Mark as read"
    if [ -f "$AGENT_DESKTOP_HOME/read" ]; then label="Already read"; fi
    printf '{"ok":true,"data":{"app":"Reader","window":{"id":"42","title":"Recipe"},"tree":{"ref_id":"@s1:e1","role":"button","name":"%s"}}}\n' "$label" ;;
  click) : > "$AGENT_DESKTOP_HOME/read"; echo '{"ok":true,"data":{}}' ;;
  *) echo '{"ok":true,"data":{}}' ;;
esac
`, { mode: 0o700 });
  const previous = process.env.UNSWITCH_AGENT_DESKTOP_PATH;
  process.env.UNSWITCH_AGENT_DESKTOP_PATH = binary;
  const broker = startTestBroker({ simulateDesktopEscape: true, dataDir: dir });
  let cleanup: Promise<void> | void = undefined;
  registerPlugin({ ...fastForwardPlugin, onRunEnd: id => (cleanup = fastForwardPlugin.onRunEnd!(id)) });
  t.after(async () => {
    await cleanup;
    if (previous === undefined) delete process.env.UNSWITCH_AGENT_DESKTOP_PATH;
    else process.env.UNSWITCH_AGENT_DESKTOP_PATH = previous;
    setHostCapabilities();
    broker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  setHostCapabilities(await broker.client.call("permissions.capabilities", { desktop: { enabled: true, readOnly: false, fullControl: true, physical: true } }));
  await refreshDesktopLocation();
  const state = user(LOCAL_USER);
  state.enabledExtensions.fastforward = true;
  const model = { provider: "fixture", id: "reader", name: "Reader fixture" };
  const prompt = buildPreparedPrompt({ task: "Mark the recipe as read.", destination: "Reader — Recipe", data: [] });
  registerModelProvider({
    id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
    runTurn: async ({ session }, request) => {
      assert.equal(request.content, prompt);
      const run = session as RunSession;
      const call = async (id: string, name: string, args: Record<string, string>) => {
        const result = await run.callTool(id, name, args, t.signal);
        const reply = await modelToolResult(run, name, result, t.signal);
        const text = reply.content.map(part => part.type === "text" ? part.text : "").join("");
        assert.equal(reply.isError, false, text);
        return text;
      };
      const windows = await call("list", "desktop_list_windows", {});
      assert.doesNotMatch(windows, /Unverified owner/);
      const window = /Reader — Recipe \[window_id: (\d+)\]/.exec(windows);
      assert.ok(window, windows);
      const target = { window_id: window[1] };
      const tree = await call("inspect", "desktop_snapshot", target);
      const button = /(@\w+:e\d+) button "Mark as read"/.exec(tree);
      assert.ok(button, tree);
      await call("mark", "desktop_click", { ref: button[1] });
      assert.match(await call("verify", "desktop_snapshot", target), /Already read/);
      run.textDelta("The recipe is marked as read.");
      return { failure: null };
    },
  });
  for (const viaVoice of [false, true]) {
    const id = viaVoice ? "voice" : "text";
    state.chats.push({ id, title: "Read recipe", model, projectId: null, createdAt: 1, updatedAt: 1,
      running: false, waiting: null, pinned: false, memoryPaused: true, preview: "" });
    const approvals = new Set<string>();
    const unsubscribe = subscribe(LOCAL_USER, event => {
      if (event.type !== "part.upsert" || event.chatId !== id) return;
      const card = event.part;
      if (card.type !== "approval" || card.status !== "pending" || approvals.has(card.id)) return;
      approvals.add(card.id);
      setImmediate(() => {
        const decision = viaVoice ? spokenDecision("Yes", approvalPrompt(card, (key, vars) => translate("en", key, vars))) : "approve";
        assert.equal(decision, "approve");
        assert.ok(decide(id, { partId: card.id, decision, via: viaVoice ? "voice" : "click",
          ...(card.verifyDisplayedRequest ? { displayedHash: createHash("sha256").update(card.details!).digest("hex") } : {}) }));
      });
    });
    const completed = new Promise<RunCompletedInfo>(resolve => {
      const off = onRunCompleted(info => { if (info.chatId === id) { off(); resolve(info); } });
    });
    try {
      assert.deepEqual(sendMessage(LOCAL_USER, id, { text: prompt, viaVoice }), { ok: true });
      const result = await completed;
      assert.equal(result.status, "done", result.error ?? "Expected the chat to finish");
      const parts = state.messages[id].at(-1)!.parts!;
      assert.ok(parts.some(p => p.type === "text" && p.text === "The recipe is marked as read."));
      const desktopApprovals = parts.filter((p) => p.type === "approval" && p.app === "desktop" && p.status === "approved");
      assert.equal(desktopApprovals.length, 1);
      if (desktopApprovals[0]?.type === "approval") {
        assert.match(desktopApprovals[0].title, /full control/i);
      }
      await cleanup;
    } finally { unsubscribe(); }
  }
});

test("DesktopAuthority falls back to per-app list-windows when macOS global window inventory times out", { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
  // Look up Finder's real PID on this Mac so bundleIdsByPid resolves com.apple.finder cleanly.
  const finderPidRaw = execFileSync("/usr/bin/osascript", [
    "-l", "JavaScript", "-e",
    'ObjC.import("AppKit"); const a = $.NSWorkspace.sharedWorkspace.runningApplications; let p = 0; for (let i = 0; i < a.count; i++) { const x = a.objectAtIndex(i); if (ObjC.unwrap(x.bundleIdentifier) === "com.apple.finder") { p = Number(x.processIdentifier); break; } } String(p);',
  ], { encoding: "utf8" }).trim();
  const finderPid = Number(finderPidRaw);
  assert.ok(Number.isInteger(finderPid) && finderPid > 0, `Expected running Finder PID, got ${finderPidRaw}`);

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-win-fallback-")));
  const adHome = join(dir, "ad");
  const adTmp = join(dir, "tmp");
  mkdirSync(adHome);
  mkdirSync(adTmp);
  const binary = join(dir, "agent-desktop");
  const logFile = join(adHome, "calls.log");
  writeFileSync(binary, `#!/bin/sh
echo "$*" >> "$AGENT_DESKTOP_HOME/calls.log"
if [ "$1" = "list-windows" ]; then
  if [ "$2" = "--app" ]; then
    if [ "$3" = "Finder" ]; then
      printf '{"ok":true,"command":"list-windows","data":[{"id":"w-9001","pid":%d,"app_name":"Finder","title":"Documents","is_focused":false},{"id":"w-9002","pid":%d,"app_name":"Finder","title":"Unswitch — http://127.0.0.1:8787","is_focused":false}]}\\n' "${finderPid}" "${finderPid}"
      exit 0
    fi
    echo '{"ok":false,"command":"list-windows","error":{"code":"TIMEOUT","message":"busy"}}'
    exit 1
  fi
  echo '{"ok":false,"command":"list-windows","error":{"code":"TIMEOUT","message":"Global application window inventory did not stabilize before deadline","details":{"kind":"global_window_inventory_unstable"}}}'
  exit 1
fi
echo '{"ok":true,"data":{}}'
`, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const signer = (data: string) => createHash("sha256").update("mac-key:" + data).digest("hex");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
  await host.setCapabilities({ enabled: true });
  const authority = new DesktopAuthority(host, dir);
  const signal = new AbortController().signal;
  const scope = await authority.begin("fallback_chat", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp, AGENT_DESKTOP_HOME: adHome };

  // 1. First list-windows probes global (TIMEOUT) and automatically falls back to per-app queries.
  const listed = await authority.prepare({
    kind: "computer-use", binaryPath: binary, desktopScope: scope, agentDesktopHome: adHome, tmpDir: adTmp,
    args: ["list-windows"], env,
  }, signal);
  listed.finish();
  assert.ok(listed.immediateResult);
  const parsed = JSON.parse(listed.immediateResult);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.windows, [
    { id: "w-9001", app: "Finder", bundle_id: "com.apple.finder", title: "Documents", focused: false },
  ]);
  assert.deepEqual(parsed.data.self_apps, ["Finder"]);
  assert.doesNotMatch(listed.immediateResult, /w-9002|127\.0\.0\.1:8787/);

  // 2. Targeted snapshot resolves Finder directly via per-app query (no new global timeout) and surfaces PERM_DENIED clearly.
  const snap = await authority.prepare({
    kind: "computer-use", binaryPath: binary, desktopScope: scope, agentDesktopHome: adHome, tmpDir: adTmp,
    args: ["snapshot", "--app", "Finder"], env,
  }, signal);
  try {
    assert.ok(snap.wrapped.args.includes("--app") && snap.wrapped.args.includes("Finder"));
    assert.ok(snap.wrapped.args.includes("--window-id") && snap.wrapped.args.includes("w-9001"));
    const denied = JSON.parse(snap.filter!(JSON.stringify({ ok: false, error: { code: "PERM_DENIED", message: "raw secret msg" } }), 1));
    assert.equal(denied.ok, false);
    assert.match(denied.error.message, /Accessibility/i);
    assert.doesNotMatch(denied.error.message, /raw secret msg/);
    const timedOut = JSON.parse(snap.filter!(JSON.stringify({ ok: false, error: { code: "TIMEOUT", message: "raw timeout details" } }), 1));
    assert.match(timedOut.error.message, /Timed out/i);
    assert.doesNotMatch(timedOut.error.message, /raw timeout details/);
    const staleRef = JSON.parse(snap.filter!(JSON.stringify({ ok: false, error: { code: "STALE_REF", message: "raw stale details" } }), 1));
    assert.match(staleRef.error.message, /STALE_REF/i);
    assert.doesNotMatch(staleRef.error.message, /raw stale details/);
    const winNotFound = JSON.parse(snap.filter!(JSON.stringify({ ok: false, error: { code: "WINDOW_NOT_FOUND", message: "raw win details" } }), 1));
    assert.match(winNotFound.error.message, /desktop_list_windows/i);
    assert.doesNotMatch(winNotFound.error.message, /raw win details/);
  } finally {
    snap.finish();
  }

  // Global list-windows was probed only once (first call); subsequent targeted snapshot went straight to --app Finder.
  const calls = readFileSync(logFile, "utf8").trim().split("\n");
  const globalProbes = calls.filter((line) => line.startsWith("list-windows --timeout-ms"));
  assert.equal(globalProbes.length, 1, `Expected 1 global probe, saw: ${calls.join(" | ")}`);
});

test("DesktopAuthority fast-paths targeted macOS window operations without running a global list-windows sweep", { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
  const finderPidRaw = execFileSync("/usr/bin/osascript", [
    "-l", "JavaScript", "-e",
    'ObjC.import("AppKit"); const a = $.NSWorkspace.sharedWorkspace.runningApplications; let p = 0; for (let i = 0; i < a.count; i++) { const x = a.objectAtIndex(i); if (ObjC.unwrap(x.bundleIdentifier) === "com.apple.finder") { p = Number(x.processIdentifier); break; } } String(p);',
  ], { encoding: "utf8" }).trim();
  const finderPid = Number(finderPidRaw);
  assert.ok(Number.isInteger(finderPid) && finderPid > 0, `Expected running Finder PID, got ${finderPidRaw}`);

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-win-fastpath-")));
  const adHome = join(dir, "ad");
  const adTmp = join(dir, "tmp");
  mkdirSync(adHome);
  mkdirSync(adTmp);
  const binary = join(dir, "agent-desktop");
  const logFile = join(adHome, "calls.log");
  writeFileSync(binary, `#!/bin/sh
echo "$*" >> "$AGENT_DESKTOP_HOME/calls.log"
if [ "$1" = "list-windows" ]; then
  if [ "$2" = "--app" ] && [ "$3" = "Finder" ]; then
    printf '{"ok":true,"command":"list-windows","data":[{"id":"w-fast-1","pid":%d,"app_name":"Finder","title":"Documents","is_focused":false}]}\\n' "${finderPid}"
    exit 0
  fi
  echo '{"ok":false,"command":"list-windows","error":{"code":"TIMEOUT","message":"global sweep should not run"}}'
  exit 1
fi
echo '{"ok":true,"data":{}}'
`, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const signer = (data: string) => createHash("sha256").update("mac-fast-key:" + data).digest("hex");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
  await host.setCapabilities({ enabled: true, fullControl: true });
  const authority = new DesktopAuthority(host, dir);
  const signal = new AbortController().signal;
  const scope = await authority.begin("fastpath_chat", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp, AGENT_DESKTOP_HOME: adHome };

  const snap = await authority.prepare({
    kind: "computer-use", binaryPath: binary, desktopScope: scope, agentDesktopHome: adHome, tmpDir: adTmp,
    args: ["snapshot", "--app", "Finder"], env,
  }, signal);
  try {
    assert.ok(snap.wrapped.args.includes("--app") && snap.wrapped.args.includes("Finder"));
    assert.ok(snap.wrapped.args.includes("--window-id") && snap.wrapped.args.includes("w-fast-1"));
  } finally {
    snap.finish();
  }

  const calls = readFileSync(logFile, "utf8").trim().split("\n");
  assert.ok(calls.some((line) => line.startsWith("list-windows --app Finder")), `Expected targeted list-windows call, saw: ${calls.join(" | ")}`);
  assert.equal(calls.filter((line) => line.startsWith("list-windows --timeout-ms")).length, 0, `Expected 0 global list-windows sweeps, saw: ${calls.join(" | ")}`);
});

test("DesktopAuthority launch resolves third-party and system macOS apps inside Seatbelt while keeping non-Info.plist reads denied", { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
  const { existsSync, readdirSync } = await import("node:fs");
  const { buildComputerUseMacProfile, spawnWrapped, wrapComputerUseCommand } = await import("../server/security/process-sandbox.ts");

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-launch-lookup-")));
  const adHome = join(dir, "ad");
  const adTmp = join(dir, "tmp");
  mkdirSync(adHome);
  mkdirSync(adTmp);
  const binary = join(dir, "agent-desktop");
  writeFileSync(binary, "#!/bin/sh\necho '{\"ok\":true,\"data\":{}}'\n", { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const launched: string[] = [];
  const signer = (data: string) => createHash("sha256").update("mac-launch-key:" + data).digest("hex");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });
  // No lookupApp override: exercises the REAL Seatbelt-confined osascript lookup path!
  const authority = new DesktopAuthority(host, dir, undefined, undefined, async (bundleId) => {
    launched.push(bundleId);
  });
  const signal = new AbortController().signal;
  const scope = await authority.begin("launch_chat", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp, AGENT_DESKTOP_HOME: adHome };

  // 1. System app by display name ("Safari" and "Notes")
  const safari = await authority.prepare({
    kind: "computer-use", binaryPath: binary, desktopScope: scope, agentDesktopHome: adHome, tmpDir: adTmp,
    args: ["launch", "--activate", "--", "Safari"], env,
  }, signal);
  safari.finish();
  assert.equal(JSON.parse(safari.immediateResult!).data.bundle_id, "com.apple.Safari");

  // 2. Third-party app in /Applications (Google Chrome if present, or any installed non-blocked /Applications/*.app)
  const thirdPartyCandidates = existsSync("/Applications/Google Chrome.app")
    ? ["Google Chrome", "com.google.Chrome"]
    : readdirSync("/Applications")
        .filter((f) => f.endsWith(".app") && !/unswitch|terminal|iterm|docker|utm|1password|bitwarden|raycast|alfred/i.test(f))
        .slice(0, 1)
        .map((f) => f.replace(/\.app$/, ""));
  for (const appArg of thirdPartyCandidates) {
    const res = await authority.prepare({
      kind: "computer-use", binaryPath: binary, desktopScope: scope, agentDesktopHome: adHome, tmpDir: adTmp,
      args: ["launch", "--activate", "--", appArg], env,
    }, signal);
    res.finish();
    const body = JSON.parse(res.immediateResult!);
    assert.equal(body.ok, true);
    assert.ok(typeof body.data.bundle_id === "string" && body.data.bundle_id.includes("."), body.data.bundle_id);
  }
  assert.equal(launched.length, 1 + thirdPartyCandidates.length);

  // 3. Blocked apps and unknown apps are still refused.
  for (const denied of ["Terminal", "System Settings", "NoSuchAppFixture12345"]) {
    await assert.rejects(
      () => authority.prepare({
        kind: "computer-use", binaryPath: binary, desktopScope: scope, agentDesktopHome: adHome, tmpDir: adTmp,
        args: ["launch", "--activate", "--", denied], env,
      }, signal),
    );
  }

  // 4. Seatbelt confinement: default Computer Use profile does NOT allow /Applications Info.plist reads,
  //    and even with allowAppInfoPlistRead, reading a sibling file (Contents/PkgInfo) inside /Applications is denied.
  assert.doesNotMatch(buildComputerUseMacProfile({ binaryPath: binary, tmpDir: adTmp }), /Info\\\.plist/);
  const probeApp = existsSync("/Applications/Google Chrome.app/Contents/PkgInfo")
    ? "/Applications/Google Chrome.app/Contents/PkgInfo"
    : readdirSync("/Applications")
        .map((f) => `/Applications/${f}/Contents/PkgInfo`)
        .find((p) => existsSync(p));
  if (probeApp) {
    const wrappedProbe = wrapComputerUseCommand(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", `ObjC.import("Foundation"); const d = $.NSData.dataWithContentsOfFile(${JSON.stringify(probeApp)}); JSON.stringify({ readable: Boolean(d && !d.isNil() && Number(d.length) > 0) });`],
      { PATH: "/usr/bin:/bin" },
      { agentDesktopHome: adHome, tmpDir: adTmp, dataDir: dir, allowAppInfoPlistRead: true },
    );
    const out = await new Promise<string>((resolve) => {
      const child = spawnWrapped(wrappedProbe, { stdio: ["ignore", "pipe", "ignore"] });
      let buf = "";
      child.stdout!.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
      child.on("close", () => resolve(buf.trim()));
    });
    assert.deepEqual(JSON.parse(out), { readable: false }, `Non-Info.plist file ${probeApp} must remain denied under Seatbelt`);
  }
});

test("same-window browser hosting Unswitch blocks only the Unswitch tab, allows switching to other tabs, prunes background Unswitch tab, and restores approved tabs across approvals", { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
  const { DesktopSessionManager } = await import("../plugins/fastforward/core/agent-desktop.ts");
  const { desktopTools } = await import("../plugins/fastforward/desktop-tools.ts");
  const { SELF_TAB_WINDOW_TITLE } = await import("../server/desktop/guardrails.ts");
  const { updateSettings } = await import("../plugins/fastforward/settings.ts");
  const { pluginContextFor } = await import("../server/core/plugins.ts");
  const { spawnWrapped } = await import("../server/security/process-sandbox.ts");
  const { readFileSync } = await import("node:fs");

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-tab-iso-")));
  const adHome = join(dir, "ad");
  const adTmp = join(dir, "tmp");
  mkdirSync(adHome);
  mkdirSync(adTmp);

  // Stateful browser fixture: tracks active tab and open tabs in simple marker files inside adHome
  // using pure /bin/sh (Seatbelt intentionally denies Python inside the Computer Use profile).
  const activeTabFile = join(adHome, "active_tab");
  const contactsOpenFile = join(adHome, "contacts_open");
  const searchOpenFile = join(adHome, "search_open");
  const typedFile = join(adHome, "typed");
  const savedFile = join(adHome, "saved");
  const setBrowserState = (activeTab: "unswitch" | "search" | "contacts", contactsOpen = true, searchOpen = true) => {
    writeFileSync(activeTabFile, activeTab);
    writeFileSync(contactsOpenFile, contactsOpen ? "1" : "0");
    writeFileSync(searchOpenFile, searchOpen ? "1" : "0");
  };
  const readBrowserState = () => ({
    activeTab: readFileSync(activeTabFile, "utf8").trim() as "unswitch" | "search" | "contacts",
    contactsOpen: readFileSync(contactsOpenFile, "utf8").trim() === "1",
    searchOpen: readFileSync(searchOpenFile, "utf8").trim() === "1",
    typed: (() => { try { return readFileSync(typedFile, "utf8"); } catch { return ""; } })(),
    saved: (() => { try { return readFileSync(savedFile, "utf8").trim() === "1"; } catch { return false; } })(),
  });
  setBrowserState("unswitch", true, true);

  const binary = join(dir, "agent-desktop");
  writeFileSync(binary, `#!/bin/sh
STATE_DIR="$AGENT_DESKTOP_HOME"
ACTIVE="unswitch"; [ -f "$STATE_DIR/active_tab" ] && IFS= read -r ACTIVE < "$STATE_DIR/active_tab"
CONTACTS_OPEN="1"; [ -f "$STATE_DIR/contacts_open" ] && IFS= read -r CONTACTS_OPEN < "$STATE_DIR/contacts_open"
SEARCH_OPEN="1"; [ -f "$STATE_DIR/search_open" ] && IFS= read -r SEARCH_OPEN < "$STATE_DIR/search_open"
VERB="$1"

case "$VERB" in
  snapshot)
    for arg in "$@"; do
      if [ "$arg" = "--skeleton" ]; then
        printf '{"ok":true,"command":"snapshot","data":{"app":"Google Chrome","window":{"id":"w-chrome-1","title":"Unswitch — http://127.0.0.1:8787"},"snapshot_id":"skel","tree":{"role":"window","name":"truncated","children":[]}}}\\n'
        exit 0
      fi
    done
    PREFIX="s_unsw"
    TITLE="Unswitch — http://127.0.0.1:8787"
    BODY='{"role":"webarea","name":"Unswitch","children":[{"ref_id":"@s_unsw:e90","role":"button","name":"Approve"},{"ref_id":"@s_unsw:e91","role":"button","name":"Always allow"},{"role":"tablist","name":"Settings tabs","children":[{"ref_id":"@s_unsw:e92","role":"tab","name":"Connections"}]},{"role":"statictext","name":"SECRET_CHAT_TOKEN"}]}'
    if [ "$ACTIVE" = "search" ]; then
      PREFIX="s_search"
      TITLE="best doctors in Palo Alto - Google Search - Google Chrome"
      BODY='{"role":"webarea","name":"Google Search","children":[{"role":"statictext","name":"Dr. John Smith, MD — 555-0199"}]}'
    elif [ "$ACTIVE" = "contacts" ]; then
      PREFIX="s_contacts"
      TITLE="Create contact - Google Contacts - Google Chrome"
      BODY='{"role":"webarea","name":"Google Contacts","children":[{"ref_id":"@s_contacts:e10","role":"textfield","name":"First name"},{"ref_id":"@s_contacts:e11","role":"button","name":"Save"},{"ref_id":"@s_contacts:e12","role":"button","name":"Send"}]}'
    fi
    TABS=""
    if [ "$SEARCH_OPEN" = "1" ]; then
      SEL=""
      if [ "$ACTIVE" = "search" ]; then SEL='"selected"'; fi
      TABS="{\\"ref_id\\":\\"@\${PREFIX}:e1\\",\\"role\\":\\"radiobutton\\",\\"name\\":\\"best doctors in Palo Alto - Google Search\\",\\"states\\":[\${SEL}]},"
    fi
    if [ "$CONTACTS_OPEN" = "1" ]; then
      SEL=""
      if [ "$ACTIVE" = "contacts" ]; then SEL='"selected"'; fi
      TABS="\${TABS}{\\"ref_id\\":\\"@\${PREFIX}:e2\\",\\"role\\":\\"radiobutton\\",\\"name\\":\\"Create contact - Google Contacts\\",\\"states\\":[\${SEL}]},"
    fi
    USEL=""
    if [ "$ACTIVE" = "unswitch" ]; then USEL='"selected"'; fi
    TABS="\${TABS}{\\"ref_id\\":\\"@\${PREFIX}:e3\\",\\"role\\":\\"radiobutton\\",\\"name\\":\\"Unswitch\\",\\"states\\":[\${USEL}],\\"children\\":[{\\"ref_id\\":\\"@\${PREFIX}:e4\\",\\"role\\":\\"button\\",\\"name\\":\\"Close\\"}]},{\\"ref_id\\":\\"@\${PREFIX}:e5\\",\\"role\\":\\"button\\",\\"name\\":\\"New Tab\\"}"
    printf '{"ok":true,"command":"snapshot","data":{"app":"Google Chrome","window":{"id":"w-chrome-1","title":"%s"},"snapshot_id":"%s","complete":true,"tree":{"role":"window","name":"%s","children":[{"role":"group","children":[{"role":"tablist","children":[%s]}]},%s]}}}\\n' "$TITLE" "$PREFIX" "$TITLE" "$TABS" "$BODY"
    ;;
  click)
    REF="$2"
    if [ -f "$STATE_DIR/hold_restore" ]; then
      printf '1' > "$STATE_DIR/restore_entered"
      kill -STOP $$
    fi
    case "$REF" in
      *:e1) printf 'search' > "$STATE_DIR/active_tab" ;;
      *:e2) printf 'contacts' > "$STATE_DIR/active_tab" ;;
      @s_contacts:e11)
        if [ "$ACTIVE" != "contacts" ]; then exit 1; fi
        printf '1' > "$STATE_DIR/saved"
        ;;
    esac
    printf '{"ok":true,"command":"click","data":{"ref":"%s"}}\\n' "$REF"
    ;;
  set-value)
    if [ "$ACTIVE" != "contacts" ]; then exit 1; fi
    IFS= read -r TYPED || true
    printf '%s' "$TYPED" > "$STATE_DIR/typed"
    printf '{"ok":true,"command":"set-value","data":{}}\\n'
    ;;
  *)
    printf '{"ok":true,"command":"%s","data":{}}\\n' "$VERB"
    ;;
esac
`, { mode: 0o700 });
  t.after(() => {
    setHostCapabilities();
    rmSync(dir, { recursive: true, force: true });
  });

  const currentTitle = () => {
    const st = readBrowserState();
    if (st.activeTab === "search") return "best doctors in Palo Alto - Google Search - Google Chrome";
    if (st.activeTab === "contacts") return "Create contact - Google Contacts - Google Chrome";
    return "Unswitch — http://127.0.0.1:8787";
  };

  const currentWindows = () => [
    { id: "w-chrome-1", pid: 101, app: "Google Chrome", bundle_id: "com.google.Chrome", title: currentTitle(), focused: true },
    { id: "w-code-self", pid: 103, app: "Code", bundle_id: "com.microsoft.VSCode", title: "unswitch — Visual Studio Code", focused: false },
    { id: "w-notes-1", pid: 102, app: "Notes", bundle_id: "com.apple.Notes", title: "Shopping list", focused: false },
  ];

  const signer = (data: string) => createHash("sha256").update("tab-iso-key:" + data).digest("hex");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
  await host.setCapabilities({ enabled: true, readOnly: false, physical: true });
  const live = { sessionId: "fixture_browser", selectedApps: ["Google Chrome"], paused: false };
  const authority = new DesktopAuthority(host, dir, async (verb) => {
    if (verb === "list-apps") {
      return {
        apps: [
          { pid: 101, name: "Google Chrome", bundle_id: "com.google.Chrome" },
          { pid: 102, name: "Notes", bundle_id: "com.apple.Notes" },
          { pid: 103, name: "Code", bundle_id: "com.microsoft.VSCode" },
        ],
      };
    }
    return { windows: currentWindows() };
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  (chat) => chat === "live_tab_fixture" ? live : undefined);

  const signal = new AbortController().signal;
  let scope = await authority.begin("tab_iso_chat", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp, AGENT_DESKTOP_HOME: adHome };
  const profile = (args: string[]) => ({
    kind: "computer-use" as const,
    binaryPath: binary,
    desktopScope: scope,
    agentDesktopHome: adHome,
    tmpDir: adTmp,
    args,
    env,
  });

  const execPrepared = async (args: string[], stdinText?: string): Promise<string> => {
    const prep = await authority.prepare(profile(args), signal);
    try {
      if (args[0] === "snapshot" && args.includes("--window-id") && !args.includes("--root")) {
        const appIdx = prep.wrapped.args.indexOf("--app");
        const winIdx = prep.wrapped.args.indexOf("--window-id");
        assert.ok(appIdx >= 0 && prep.wrapped.args[appIdx + 1] === "Google Chrome", `Expected --app Google Chrome in ${prep.wrapped.args.join(" ")}`);
        assert.ok(winIdx >= 0 && prep.wrapped.args[winIdx + 1] === "w-chrome-1", `Expected --window-id w-chrome-1 in ${prep.wrapped.args.join(" ")}`);
      }
      if (prep.immediateResult !== undefined) return prep.immediateResult;
      const out = await new Promise<{ stdout: string; code: number }>((resolve, reject) => {
        const child = spawnWrapped(prep.wrapped, { cwd: adTmp, stdio: ["pipe", "pipe", "ignore"] });
        let buf = "";
        child.stdout!.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
        child.once("error", reject);
        child.once("close", (code) => resolve({ stdout: buf, code: code ?? 1 }));
        if (stdinText !== undefined) child.stdin!.write(stdinText);
        child.stdin!.end();
      });
      return prep.filter ? prep.filter(out.stdout, out.code) : out.stdout;
    } finally {
      prep.finish();
    }
  };

  // 1. list-windows exposes Chrome w-chrome-1 with sanitized self_tab_active placeholder (zero Unswitch URL/title leak),
  //    while non-browser Code window showing Unswitch stays completely hidden from `windows`.
  const listPrep = await authority.prepare(profile(["list-windows"]), signal);
  const filteredListRaw = listPrep.filter!(JSON.stringify({ ok: true, command: "list-windows", data: { windows: currentWindows() } }), 0);
  listPrep.finish();
  assert.doesNotMatch(filteredListRaw, /127\.0\.0\.1:8787|w-code-self/);
  const filteredList = JSON.parse(filteredListRaw);
  assert.deepEqual(filteredList.data.windows, [
    { id: "w-chrome-1", app: "Google Chrome", bundle_id: "com.google.Chrome", title: SELF_TAB_WINDOW_TITLE, focused: true, self_tab_active: true },
    { id: "w-notes-1", app: "Notes", bundle_id: "com.apple.Notes", title: "Shopping list", focused: false },
  ]);
  assert.deepEqual(filteredList.data.self_apps, ["Google Chrome", "Code"]);

  // 2. While Unswitch tab is active in w-chrome-1, find/screenshot/menubar/press/focus-window are all refused by broker.
  for (const denied of [
    ["find", "--window-id", "w-chrome-1", "--role", "button"],
    ["screenshot", "--window-id", "w-chrome-1"],
    ["snapshot", "--window-id", "w-chrome-1", "--surface", "menubar"],
    ["press", "cmd+1", "--window-id", "w-chrome-1"],
    ["focus-window", "--window-id", "w-chrome-1"],
  ]) {
    await assert.rejects(() => authority.prepare(profile(denied), signal), /target or its permission changed/i, `${denied.join(" ")} must be refused while Unswitch tab is active`);
  }

  // 3. Snapshot of w-chrome-1 while Unswitch tab is active runs in tabStripOnly mode (even if --skeleton was passed):
  //    exposes ONLY non-Unswitch tabs; strips entire Unswitch webarea, Approve/Always allow, DOM tablist, Unswitch tab, Close & New Tab.
  const tabSnapRaw = await execPrepared(["snapshot", "-i", "--compact", "--skeleton", "--window-id", "w-chrome-1"]);
  assert.doesNotMatch(tabSnapRaw, /Approve|Always allow|Connections|SECRET_CHAT_TOKEN|127\.0\.0\.1:8787|New Tab|e90|e91|e92|e3|e4|e5/);
  assert.match(tabSnapRaw, /best doctors in Palo Alto - Google Search/);
  assert.match(tabSnapRaw, /Create contact - Google Contacts/);
  const tabSnap = JSON.parse(tabSnapRaw);
  assert.equal(tabSnap.ok, true);
  assert.equal(tabSnap.data.ref_count, 2);

  // Non-click operations on tabSwitchOnly refs and clicks on stripped Unswitch refs are strictly refused.
  for (const denied of [
    ["click", "@s_unsw:e90"],
    ["click", "@s_unsw:e3"],
    ["click", "@s_unsw:e92"],
    ["set-value", "@s_unsw:e1", "--stdin"],
    ["double-click", "@s_unsw:e1"],
    ["right-click", "@s_unsw:e1"],
  ]) {
    await assert.rejects(() => authority.prepare(profile(denied), signal), /target or its permission changed/i, `${denied.join(" ")} must be refused`);
  }

  // 4. Click Tab 1 ("best doctors in Palo Alto - Google Search") -> switches Chrome away from Unswitch -> snapshot reads search page
  //    while pruning the background Unswitch tab from Chrome's tab bar!
  const clickTab1 = JSON.parse(await execPrepared(["click", "@s_unsw:e1"]));
  assert.equal(clickTab1.ok, true);
  assert.equal(readBrowserState().activeTab, "search");

  const searchSnapRaw = await execPrepared(["snapshot", "-i", "--compact", "--window-id", "w-chrome-1"]);
  assert.match(searchSnapRaw, /Dr\. John Smith, MD/);
  assert.match(searchSnapRaw, /Create contact - Google Contacts/);
  assert.doesNotMatch(searchSnapRaw, /@s_search:e3|"Unswitch"/);
  await assert.rejects(() => authority.prepare(profile(["click", "@s_search:e3"]), signal), /target or its permission changed/i);

  // `find` on w-chrome-1 also prunes background Unswitch tab matches.
  const findPrep = await authority.prepare(profile(["find", "--window-id", "w-chrome-1", "--role", "tab"]), signal);
  const findFiltered = JSON.parse(findPrep.filter!(JSON.stringify({
    ok: true,
    command: "find",
    data: {
      snapshot_id: "s_find",
      matches: [
        { ref_id: "@s_find:e2", role: "radiobutton", name: "Create contact - Google Contacts" },
        { ref_id: "@s_find:e3", role: "radiobutton", name: "Unswitch" },
      ],
    },
  }), 0));
  findPrep.finish();
  assert.equal(findFiltered.data.matches.length, 1);
  assert.equal(findFiltered.data.matches[0].ref_id, "@s_find:e2");
  await assert.rejects(() => authority.prepare(profile(["click", "@s_find:e3"]), signal));

  // A page radio button returned without ancestry keeps its exact ref, even if a browser tab has its label.
  const pageClick = await authority.prepare(profile(["click", "@s_find:e2"]), signal);
  assert.ok(pageClick.wrapped.args.includes("@s_find:e2"));
  pageClick.finish();

  // 5. Approval-card round-trip #1: simulate user switching back to Unswitch tab to click Approve on switching to Tab 2 (@s_search:e2).
  setBrowserState("unswitch", true, true);
  const clickTab2 = JSON.parse(await execPrepared(["click", "@s_search:e2"]));
  assert.equal(clickTab2.ok, true);
  assert.equal(readBrowserState().activeTab, "contacts");

  // 6. Snapshot Tab 2 ("Create contact - Google Contacts") to get First name (@s_contacts:e10) and Save (@s_contacts:e11).
  const contactsSnapRaw = await execPrepared(["snapshot", "-i", "--compact", "--window-id", "w-chrome-1"]);
  assert.match(contactsSnapRaw, /@s_contacts:e10/);
  assert.match(contactsSnapRaw, /@s_contacts:e11/);
  assert.doesNotMatch(contactsSnapRaw, /@s_contacts:e3|"Unswitch"/);

  // 7. Approval-card round-trip #2: user switches back to Unswitch tab to click Approve on typing "John" into @s_contacts:e10
  //    and clicking Save (@s_contacts:e11). Broker automatically restores Tab 2 before dispatching each action!
  setBrowserState("unswitch", true, true);
  const fillRes = JSON.parse(await execPrepared(["set-value", "@s_contacts:e10", "--stdin"], "John"));
  assert.equal(fillRes.ok, true);
  assert.equal(readBrowserState().activeTab, "contacts");
  assert.equal(readBrowserState().typed, "John");

  setBrowserState("unswitch", true, true);
  const saveRes = JSON.parse(await execPrepared(["click", "@s_contacts:e11"]));
  assert.equal(saveRes.ok, true);
  assert.equal(readBrowserState().activeTab, "contacts");
  assert.equal(readBrowserState().saved, true);

  // 8. Even with Contacts active, focused, and physical=true, press & --headed typing remain refused because Chrome hosts an Unswitch tab.
  for (const denied of [
    ["press", "cmd+3", "--window-id", "w-chrome-1"],
    ["press", "return", "--window-id", "w-chrome-1"],
    ["--headed", "type", "@s_contacts:e10", "--stdin"],
    ["--headed", "set-value", "@s_contacts:e10", "--stdin"],
    ["--headed", "clear", "@s_contacts:e10"],
  ]) {
    await assert.rejects(() => authority.prepare(profile(denied), signal), /target or its permission changed/i, `${denied.join(" ")} must stay refused`);
  }

  // 9. Fail-closed: if Contacts tab was closed while user is on Unswitch, restoring fails closed and never touches Unswitch.
  setBrowserState("unswitch", false, false);
  await assert.rejects(() => authority.prepare(profile(["set-value", "@s_contacts:e10", "--stdin"]), signal), /target or its permission changed/i);
  const emptyTabSnap = JSON.parse(await execPrepared(["snapshot", "-i", "--compact", "--window-id", "w-chrome-1"]));
  assert.equal(emptyTabSnap.data.ref_count, 0);
  assert.doesNotMatch(JSON.stringify(emptyTabSnap), /Approve|SECRET_CHAT_TOKEN|127\.0\.0\.1:8787/);

  setBrowserState("contacts", true, true);
  await execPrepared(["snapshot", "-i", "--compact", "--window-id", "w-chrome-1"]);
  setBrowserState("unswitch", true, true);
  writeFileSync(join(adHome, "hold_restore"), "");
  const pending = authority.prepare(profile(["set-value", "@s_contacts:e10", "--stdin"]), signal);
  const stopped = assert.rejects(pending);
  const { existsSync } = await import("node:fs");
  const deadline = Date.now() + 5000;
  while (!existsSync(join(adHome, "restore_entered")) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(existsSync(join(adHome, "restore_entered")));
  assert.equal(authority.preparationChildren(name => name === "ad-" + scope).length, 1);
  authority.erase(name => name === "ad-" + scope);
  await stopped;
  assert.equal(authority.preparationChildren().length, 0);
  assert.equal(readBrowserState().activeTab, "unswitch");
  rmSync(join(adHome, "hold_restore"));

  await host.setCapabilities({ enabled: true, readOnly: true });
  scope = await authority.begin("readonly_tab", signal);
  setBrowserState("contacts", true, true);
  await execPrepared(["snapshot", "-i", "--compact", "--window-id", "w-chrome-1"]);
  setBrowserState("unswitch", true, true);
  await assert.rejects(() => authority.prepare(profile(["snapshot", "--root", "@s_contacts:e10"]), signal));
  assert.equal(readBrowserState().activeTab, "unswitch");

  // Live can leave the protected tab, transfer text between pages, and use
  // semantic fill. Old refs must never flip the browser back to the source.
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true, liveStreaming: true });
  scope = await authority.begin("live_tab_fixture", signal, false, live.sessionId);
  const liveSnapshot = () => execPrepared(["snapshot", "-i", "--compact", "--window-id", "w-chrome-1"]);
  await liveSnapshot();
  await execPrepared(["click", "@s_unsw:e1"]);
  assert.equal(readBrowserState().activeTab, "search");
  await assert.rejects(authority.prepare(profile(["click", "@s_unsw:e2"]), signal));
  const liveSource = JSON.parse(await liveSnapshot());
  assert.equal(liveSource.data.protected_browser_sibling, true);
  await execPrepared(["click", "@s_search:e2"]);
  assert.equal(readBrowserState().activeTab, "contacts");
  await assert.rejects(authority.prepare(profile(["click", "@s_search:e1"]), signal));
  assert.equal(readBrowserState().activeTab, "contacts");
  await liveSnapshot();
  await execPrepared(["set-value", "@s_contacts:e10", "--stdin"], "Sample");
  assert.equal(readBrowserState().typed, "Sample");
  await assert.rejects(authority.prepare(profile(["press", "cmd+v", "--window-id", "w-chrome-1"]), signal));
  const sendArgs = ["click", "@s_contacts:e12"];
  // Live without explicit commit consent stops here, with no token to replay or restore a tab.
  const blocked = JSON.parse(await execPrepared(sendArgs));
  assert.equal(blocked.error.code, "LIVE_COMMIT_BLOCKED");
  assert.equal(blocked.error.details, undefined);
  setBrowserState("unswitch");
  await assert.rejects(authority.prepare(profile(["set-value", "@s_contacts:e10", "--stdin"]), signal));
  await assert.rejects(authority.prepare({ ...profile(sendArgs), commitToken: "a".repeat(48) }, signal));
  assert.equal(readBrowserState().activeTab, "unswitch");

  // 10. Tool-layer review() checks: desktop_list_windows highlights [Unswitch tab active]; snapshot(window_id) asks to read Chrome,
  //     find/screenshot/switch_to while selfTabActive are refused cleanly before any approval card, and closed apps keep open_app working.
  setBrowserState("unswitch", true, true);
  const broker = startTestBroker({ simulateDesktopEscape: true, dataDir: dir });
  t.after(() => broker.close());
  setHostCapabilities(await broker.client.call("permissions.capabilities", { desktop: { enabled: true, readOnly: false, physical: true } }));
  const pluginCtx = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(pluginCtx, { computerUseEnabled: true, paused: false, computerUseAccess: "ask-every" });
  const sessions = new DesktopSessionManager({
    locateBinary: () => binary,
    runCommand: async (_bin, args) => {
      if (args[0] === "list-windows") {
        return { ok: true, data: filteredList.data, retrySafe: false, needsFreshSnapshot: false, rawStdout: filteredListRaw };
      }
      if (args[0] === "snapshot") {
        return { ok: true, data: tabSnap.data, retrySafe: false, needsFreshSnapshot: false, rawStdout: tabSnapRaw };
      }
      return { ok: true, data: { session_id: "s-tab-iso" }, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" };
    },
  });
  const tools = desktopTools(pluginCtx, sessions);
  const byName = (name: string) => tools.find((tool) => tool.name === name)!;
  const toolCtx = { userId: LOCAL_USER, chatId: "tab_iso_chat", chatTitle: "Tab isolation test", projectId: null, memoryAllowed: false } as never;

  try {
    const listOut = await byName("desktop_list_windows").run({}, toolCtx, signal);
    assert.match(listOut.text, /Google Chrome .*\[window_id: w-chrome-1\].*\[Unswitch tab active/i);
    assert.match(listOut.text, /ONLY the Unswitch tab is protected/i);
    assert.doesNotMatch(listOut.text, /127\.0\.0\.1:8787|w-code-self/);

    // Bare app name still requires explicit window_id; snapshot(window_id) passes review() to show the other open tabs.
    assert.equal(byName("desktop_snapshot").review!({ app: "Google Chrome" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_snapshot").review!({ window_id: "w-chrome-1" }, toolCtx).outcome, "ask");
    assert.equal(byName("desktop_snapshot").review!({ window_id: "w-chrome-1", surface: "menubar" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_find").review!({ window_id: "w-chrome-1", role: "textfield" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_screenshot").review!({ app: "Google Chrome" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_switch_app").review!({ app: "Google Chrome", window_id: "w-chrome-1", action: "switch_to" }, toolCtx).outcome, "refuse");

    // Approve reading Chrome, snapshot tab strip, verify clicking non-Unswitch tab passes review() while double-click & type are refused.
    byName("desktop_snapshot").onApprove!({ window_id: "w-chrome-1" }, toolCtx);
    await byName("desktop_snapshot").run({ window_id: "w-chrome-1" }, toolCtx, signal);
    assert.equal(byName("desktop_click").review!({ ref: "@s_unsw:e1" }, toolCtx).outcome, "ask");
    assert.equal(byName("desktop_click").review!({ ref: "@s_unsw:e1", action: "double_click" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_type").review!({ ref: "@s_unsw:e1", text: "x" }, toolCtx).outcome, "refuse");

    // Clicking the tab clears selfTabActive on the window so follow-up find/screenshot reviews work immediately.
    await byName("desktop_click").run({ ref: "@s_unsw:e1" }, toolCtx, signal);
    assert.equal(byName("desktop_find").review!({ window_id: "w-chrome-1", role: "textfield" }, toolCtx).outcome, "allow");

    // A genuinely closed app is still refused at review() for snapshot/switch_to while open_app still offers a card.
    assert.equal(byName("desktop_snapshot").review!({ app: "Calendar" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_switch_app").review!({ app: "Calendar", action: "switch_to" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_switch_app").review!({ app: "Calendar", action: "open_app" }, toolCtx).outcome, "ask");
  } finally {
    await sessions.endRun("tab_iso_chat");
  }
});

test("multi-window browser hosting Unswitch allows window_id snapshot, find, screenshot, click, and headless text entry on another window while blocking press and headed typing", { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
  const { DesktopSessionManager } = await import("../plugins/fastforward/core/agent-desktop.ts");
  const { desktopTools } = await import("../plugins/fastforward/desktop-tools.ts");
  const { SELF_TAB_WINDOW_TITLE } = await import("../server/desktop/guardrails.ts");
  const { updateSettings } = await import("../plugins/fastforward/settings.ts");
  const { pluginContextFor } = await import("../server/core/plugins.ts");

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-self-multi-")));
  const adHome = join(dir, "ad");
  const adTmp = join(dir, "tmp");
  mkdirSync(adHome);
  mkdirSync(adTmp);
  const binary = join(dir, "agent-desktop");
  writeFileSync(binary, "#!/bin/sh\necho '{\"ok\":true,\"data\":{}}'\n", { mode: 0o700 });
  t.after(() => {
    setHostCapabilities();
    rmSync(dir, { recursive: true, force: true });
  });

  let contactsWindowTitle = "Google Contacts - Google Chrome";
  let contactsFocused = false;
  const currentWindows = () => [
    { id: "w-chrome-self", pid: 201, app: "Google Chrome", bundle_id: "com.google.Chrome", title: "Unswitch — http://127.0.0.1:8787", focused: !contactsFocused },
    { id: "w-chrome-contacts", pid: 201, app: "Google Chrome", bundle_id: "com.google.Chrome", title: contactsWindowTitle, focused: contactsFocused },
  ];

  const signer = (data: string) => createHash("sha256").update("self-multi-key:" + data).digest("hex");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
  await host.setCapabilities({ enabled: true, readOnly: false, physical: true });
  const authority = new DesktopAuthority(host, dir, async (verb) => {
    if (verb === "list-apps") {
      return { apps: [{ pid: 201, name: "Google Chrome", bundle_id: "com.google.Chrome" }] };
    }
    return { windows: currentWindows() };
  });

  const signal = new AbortController().signal;
  const scope = await authority.begin("multi_self_chat", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp, AGENT_DESKTOP_HOME: adHome };
  const profile = (args: string[]) => ({
    kind: "computer-use" as const,
    binaryPath: binary,
    desktopScope: scope,
    agentDesktopHome: adHome,
    tmpDir: adTmp,
    args,
    env,
  });

  // 1. list-windows exposes w-chrome-contacts AND w-chrome-self (sanitized placeholder with self_tab_active: true) + self_apps: ["Google Chrome"].
  const listPrep = await authority.prepare(profile(["list-windows"]), signal);
  const filteredListRaw = listPrep.filter!(JSON.stringify({ ok: true, command: "list-windows", data: { windows: currentWindows() } }), 0);
  listPrep.finish();
  const filteredList = JSON.parse(filteredListRaw);
  assert.deepEqual(filteredList.data.windows, [
    { id: "w-chrome-self", app: "Google Chrome", bundle_id: "com.google.Chrome", title: SELF_TAB_WINDOW_TITLE, focused: true, self_tab_active: true },
    { id: "w-chrome-contacts", app: "Google Chrome", bundle_id: "com.google.Chrome", title: "Google Contacts - Google Chrome", focused: false },
  ]);
  assert.deepEqual(filteredList.data.self_apps, ["Google Chrome"]);
  assert.doesNotMatch(filteredListRaw, /127\.0\.0\.1:8787/);

  // 2. Snapshot of w-chrome-self runs strictly in tabStripOnly mode (never leaks page content), while find/screenshot on w-chrome-self fail closed.
  await assert.rejects(() => authority.prepare(profile(["screenshot", "--window-id", "w-chrome-self"]), signal));
  await assert.rejects(() => authority.prepare(profile(["find", "--window-id", "w-chrome-self", "--role", "button"]), signal));

  // 3. Snapshot of w-chrome-contacts succeeds, enforces window.id presence, and registers refs.
  const snapPrep = await authority.prepare(profile(["snapshot", "-i", "--compact", "--window-id", "w-chrome-contacts"]), signal);
  try {
    assert.throws(
      () => snapPrep.filter!(JSON.stringify({ ok: true, command: "snapshot", data: { app: "Google Chrome", tree: [] } }), 0),
      /omitted window identity/i,
    );
    const snapJson = snapPrep.filter!(JSON.stringify({
      ok: true,
      command: "snapshot",
      data: {
        app: "Google Chrome",
        window: { id: "w-chrome-contacts", title: contactsWindowTitle },
        snapshot_id: "s1",
        complete: true,
        tree: {
          role: "window",
          name: contactsWindowTitle,
          children: [
            { ref_id: "@s1:e1", role: "button", name: "Save" },
            { ref_id: "@s1:e2", role: "textfield", name: "First name" },
          ],
        },
      },
    }), 0);
    assert.equal(JSON.parse(snapJson).ok, true);
  } finally {
    snapPrep.finish();
  }

  // 4. `find` and `screenshot` with agent-desktop 1.2's real schemas (which omit `window`) succeed
  //    while still rejecting mismatched app/window fields if returned.
  const findPrep = await authority.prepare(profile(["find", "--window-id", "w-chrome-contacts", "--role", "textfield", "--name", "First name"]), signal);
  try {
    assert.throws(
      () => findPrep.filter!(JSON.stringify({ ok: true, command: "find", data: { app: "Notes", snapshot_id: "s2", matches: [] } }), 0),
      /answered for Notes/i,
    );
    const findJson = findPrep.filter!(JSON.stringify({
      ok: true,
      command: "find",
      data: {
        snapshot_id: "s2",
        total_matches: 1,
        matches: [{ ref_id: "@s2:e1", role: "textfield", name: "First name" }],
      },
    }), 0);
    assert.equal(JSON.parse(findJson).ok, true);
  } finally {
    findPrep.finish();
  }

  const shotPrep = await authority.prepare(profile(["screenshot", "--window-id", "w-chrome-contacts"]), signal);
  try {
    assert.throws(
      () => shotPrep.filter!(JSON.stringify({ ok: true, command: "screenshot", data: { window: { id: "w-chrome-self", title: "Unswitch" }, data: "iVBORw0=" } }), 0),
      /answered for|own browser window/i,
    );
    const shotJson = shotPrep.filter!(JSON.stringify({
      ok: true,
      command: "screenshot",
      data: { format: "png", width: 800, height: 600, scale_factor: 2, data: "iVBORw0=" },
    }), 0);
    assert.equal(JSON.parse(shotJson).ok, true);
  } finally {
    shotPrep.finish();
  }

  // 5. Headless semantic click, set-value, type, and clear on verified refs in w-chrome-contacts SUCCEED
  //    even while Unswitch stays open (and focused!) in w-chrome-self.
  for (const args of [
    ["click", "@s1:e1"],
    ["set-value", "@s1:e2", "--stdin"],
    ["type", "@s1:e2", "--stdin"],
    ["clear", "@s1:e2"],
    ["set-value", "@s2:e1", "--stdin"],
  ]) {
    const op = await authority.prepare(profile(args), signal);
    op.finish();
  }

  // 6. Even when w-chrome-contacts is exclusively focused and physical input is enabled,
  //    raw `press` and `--headed` text entry remain strictly refused while Chrome hosts an Unswitch window.
  contactsFocused = true;
  for (const deniedArgs of [
    ["press", "return", "--window-id", "w-chrome-contacts"],
    ["--headed", "type", "@s1:e2", "--stdin"],
    ["--headed", "set-value", "@s1:e2", "--stdin"],
    ["--headed", "clear", "@s1:e2"],
  ]) {
    await assert.rejects(
      () => authority.prepare(profile(deniedArgs), signal),
      /target or its permission changed/i,
      `Expected ${deniedArgs.join(" ")} to be refused while Chrome has an Unswitch window`,
    );
  }

  // 7. Tool-layer review() enforces the same contract: bare app name refused, window_id snapshot/fill/type/clear
  //    allowed for review, while press and type_keys are refused before any approval card.
  const broker = startTestBroker({ simulateDesktopEscape: true, dataDir: dir });
  t.after(() => broker.close());
  setHostCapabilities(await broker.client.call("permissions.capabilities", { desktop: { enabled: true, readOnly: false, physical: true } }));
  const pluginCtx = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(pluginCtx, { computerUseEnabled: true, paused: false, computerUseAccess: "ask-every", allowPhysicalInput: true });
  const sessions = new DesktopSessionManager({
    locateBinary: () => binary,
    runCommand: async (_bin, args) => {
      if (args[0] === "list-windows") {
        return { ok: true, data: filteredList.data, retrySafe: false, needsFreshSnapshot: false, rawStdout: filteredListRaw };
      }
      if (args[0] === "snapshot") {
        return {
          ok: true,
          data: {
            app: "Google Chrome",
            window: { id: "w-chrome-contacts", title: contactsWindowTitle },
            snapshot_id: "s1",
            complete: true,
            tree: {
              role: "window",
              name: contactsWindowTitle,
              children: [{ ref_id: "@s1:e2", role: "textfield", name: "First name" }],
            },
          },
          retrySafe: false,
          needsFreshSnapshot: false,
          rawStdout: "",
        };
      }
      return { ok: true, data: { session_id: "s-multi" }, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" };
    },
  });
  const tools = desktopTools(pluginCtx, sessions);
  const byName = (name: string) => tools.find((tool) => tool.name === name)!;
  const toolCtx = { userId: LOCAL_USER, chatId: "multi_self_chat", chatTitle: "Multi Chrome test", projectId: null, memoryAllowed: false } as never;

  try {
    await byName("desktop_list_windows").run({}, toolCtx, signal);
    assert.equal(byName("desktop_snapshot").review!({ app: "Google Chrome" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_snapshot").review!({ window_id: "w-chrome-contacts" }, toolCtx).outcome, "ask");
    byName("desktop_snapshot").onApprove!({ window_id: "w-chrome-contacts" }, toolCtx);
    await byName("desktop_snapshot").run({ window_id: "w-chrome-contacts" }, toolCtx, signal);

    assert.equal(byName("desktop_type").review!({ mode: "fill", ref: "@s1:e2", text: "John" }, toolCtx).outcome, "ask");
    assert.equal(byName("desktop_type").review!({ mode: "type", ref: "@s1:e2", text: "John" }, toolCtx).outcome, "ask");
    assert.equal(byName("desktop_type").review!({ mode: "clear", ref: "@s1:e2" }, toolCtx).outcome, "ask");
    assert.equal(byName("desktop_type").review!({ mode: "type_keys", ref: "@s1:e2", text: "John" }, toolCtx).outcome, "refuse");
    assert.equal(byName("desktop_press").review!({ window_id: "w-chrome-contacts", keys: "return" }, toolCtx).outcome, "refuse");
  } finally {
    await sessions.endRun("multi_self_chat");
  }

  // 8. TOCTOU: if w-chrome-contacts switches to an Unswitch tab, recorded refs immediately stop working.
  contactsWindowTitle = "Unswitch — http://127.0.0.1:8787";
  await assert.rejects(() => authority.prepare(profile(["set-value", "@s1:e2", "--stdin"]), signal));
  await assert.rejects(() => authority.prepare(profile(["click", "@s1:e1"]), signal));
});

test("real agent-desktop binary completes session and interaction lock lifecycle under Computer Use Seatbelt while vault, sibling /private/tmp, and parent dirs stay denied", { skip: process.platform !== "darwin", timeout: 45000 }, async t => {
  const { chmodSync, existsSync } = await import("node:fs");
  const { buildComputerUseMacProfile, spawnWrapped, wrapComputerUseCommand } = await import("../server/security/process-sandbox.ts");
  const realBinary = "/opt/homebrew/bin/agent-desktop";
  if (!existsSync(realBinary)) return;

  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-live-ad-")));
  const childWork = join(dataDir, "child-work");
  const adHome = join(childWork, "ad-live");
  const adTmp = join(childWork, "tmp-live");
  const siblingTmpProbe = `/private/tmp/unswitch-seatbelt-denied-${process.pid}`;
  mkdirSync(childWork, { mode: 0o700 });
  chmodSync(childWork, 0o700);
  mkdirSync(adHome, { mode: 0o700 });
  chmodSync(adHome, 0o700);
  mkdirSync(adTmp, { mode: 0o700 });
  chmodSync(adTmp, 0o700);
  writeFileSync(join(dataDir, "vault.enc"), "top-secret-vault", { mode: 0o600 });
  writeFileSync(join(dataDir, "state.json"), "top-secret-state", { mode: 0o600 });
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(siblingTmpProbe, { force: true });
  });

  // 0. Profile scoping checks: lockDir & private cursor unix-socket are gated on agentDesktopHome, screencapture on allowScreencapture.
  const uid = process.getuid!();
  const lockDir = `/private/tmp/agent-desktop-${uid}`;
  const defaultProfile = buildComputerUseMacProfile({ binaryPath: realBinary, agentDesktopHome: adHome, tmpDir: adTmp, dataDir });
  assert.ok(defaultProfile.includes(`(subpath "${lockDir}")`), "expected Computer Use Seatbelt profile to allow per-user interaction lock dir");
  assert.ok(
    defaultProfile.includes(`(allow network-bind network-inbound network-outbound (local unix-socket (subpath "${lockDir}")))`) &&
      defaultProfile.includes(`(allow network-outbound (remote unix-socket (subpath "${lockDir}")))`),
    "expected Computer Use Seatbelt profile to allow private cursor-overlay unix sockets inside lockDir",
  );
  assert.doesNotMatch(defaultProfile, /\/usr\/sbin\/screencapture/, "screencapture must stay denied unless allowScreencapture is set");
  assert.doesNotMatch(defaultProfile, /com\.apple\.screencapture/, "screencapture preferences must stay denied unless allowScreencapture is set");
  const screenshotProfile = buildComputerUseMacProfile({ binaryPath: realBinary, agentDesktopHome: adHome, tmpDir: adTmp, dataDir, allowScreencapture: true });
  assert.ok(screenshotProfile.includes('(literal "/usr/sbin/screencapture")'), "expected screenshot opt-in to allow /usr/sbin/screencapture");
  assert.ok(screenshotProfile.includes('(preference-domain "com.apple.screencapture")'), "expected screenshot opt-in to allow com.apple.screencapture preferences");
  const observerStyleProfile = buildComputerUseMacProfile({ binaryPath: realBinary, dataDir });
  assert.doesNotMatch(observerStyleProfile, /\/private\/tmp\/agent-desktop-/, "profiles without agentDesktopHome must not open the interaction lock dir");
  assert.doesNotMatch(observerStyleProfile, /\(allow network[^\n]*unix-socket/, "profiles without agentDesktopHome must not allow cursor-overlay unix sockets");

  const runLive = (args: string[], extraEnv: Record<string, string> = {}, stdinText?: string) =>
    new Promise<{ code: number; out: string; err: string }>((resolve, reject) => {
      const wrapped = wrapComputerUseCommand(
        realBinary,
        args,
        { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp, AGENT_DESKTOP_HOME: adHome, ...extraEnv },
        { agentDesktopHome: adHome, tmpDir: adTmp, dataDir },
      );
      const child = spawnWrapped(wrapped, { cwd: adTmp, stdio: [stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout!.on("data", (c: Buffer) => { out += c.toString("utf8"); });
      child.stderr!.on("data", (c: Buffer) => { err += c.toString("utf8"); });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code: code ?? 1, out: out.trim(), err: err.trim() }));
      if (stdinText !== undefined) {
        child.stdin!.write(stdinText);
        child.stdin!.end();
      }
    });

  // 1. session start must canonicalize AGENT_DESKTOP_HOME cleanly inside Seatbelt (no OS EPERM / INTERNAL).
  const started = await runLive(["session", "start", "--name", "Unswitch", "--cursor"]);
  assert.equal(started.code, 0, `session start failed: ${started.out} ${started.err}`);
  const startJson = JSON.parse(started.out) as { ok: boolean; data?: { session_id?: string } };
  assert.equal(startJson.ok, true);
  const sessionId = startJson.data?.session_id;
  assert.ok(typeof sessionId === "string" && sessionId.length > 0);

  // 2. cursor-overlay enable and status succeed with AGENT_DESKTOP_SESSION.
  const overlay = await runLive(["cursor-overlay", "enable", "--label", "Operating", "--accent", "#4299FF"], { AGENT_DESKTOP_SESSION: sessionId });
  assert.equal(overlay.code, 0, `cursor-overlay failed: ${overlay.out} ${overlay.err}`);
  const overlayJson = JSON.parse(overlay.out) as { ok?: boolean; data?: { rendered?: boolean } };
  assert.equal(overlayJson.ok, true);
  if (!process.env.CI) {
    assert.equal(overlayJson.data?.rendered, true, `expected cursor-overlay to render inside Seatbelt: ${overlay.out}`);
  }

  const status = await runLive(["status"], { AGENT_DESKTOP_SESSION: sessionId });
  assert.equal(status.code, 0, `status failed: ${status.out} ${status.err}`);
  const statusJson = JSON.parse(status.out) as { ok: boolean; data?: { state_root?: string } };
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.data?.state_root, adHome);

  // 3. Interaction commands must acquire `/private/tmp/agent-desktop-<uid>` without failing with INTERNAL (os error 1).
  const ref = "@s13xfz79qexroj:e72";
  for (const [args, stdinText] of [
    [["click", ref], undefined],
    [["set-value", ref, "--stdin"], "Dr. Smith"],
    [["type", ref, "--stdin"], "Dr. Smith"],
    [["clear", ref], undefined],
    [["select", ref, "Option"], undefined],
    [["scroll", ref, "--direction", "down"], undefined],
    [["focus-window", "--window-id", "w-99999999"], undefined],
    [["press", "escape", "--app", "UnswitchNoSuchApp12345"], undefined],
  ] as [string[], string | undefined][]) {
    const res = await runLive(args, { AGENT_DESKTOP_SESSION: sessionId }, stdinText);
    let parsed: { ok?: boolean; error?: { code?: string; message?: string } };
    try {
      parsed = JSON.parse(res.out) as { ok?: boolean; error?: { code?: string; message?: string } };
    } catch {
      assert.fail(`${args[0]} returned non-JSON output under Seatbelt: out=${res.out} err=${res.err}`);
    }
    assert.notEqual(
      parsed.error?.code,
      "INTERNAL",
      `${args[0]} failed with Seatbelt/OS INTERNAL error: ${res.out} ${res.err}`,
    );
  }

  // 4. cursor-overlay disable and session end both exit 0 with ok: true inside Seatbelt.
  const overlayDisable = await runLive(["cursor-overlay", "disable"], { AGENT_DESKTOP_SESSION: sessionId });
  assert.equal(overlayDisable.code, 0, `cursor-overlay disable failed: ${overlayDisable.out} ${overlayDisable.err}`);
  assert.equal(JSON.parse(overlayDisable.out).ok, true);

  const ended = await runLive(["session", "end", sessionId]);
  assert.equal(ended.code, 0, `session end failed: ${ended.out} ${ended.err}`);
  assert.equal(JSON.parse(ended.out).ok, true);

  // 5. Security verification: under the exact Computer Use Seatbelt profile, metadata traversal on
  //    dataDir, child-work, and /private/tmp MUST NOT allow reading vault.enc/state.json, listing
  //    any of those dirs, or writing sibling files directly inside /private/tmp.
  const profile = buildComputerUseMacProfile({
    binaryPath: "/usr/bin/osascript",
    agentDesktopHome: adHome,
    tmpDir: adTmp,
    dataDir,
  });
  const probeScript = [
    'ObjC.import("Foundation");',
    "const fm = $.NSFileManager.defaultManager;",
    `const vault = $.NSData.dataWithContentsOfFile(${JSON.stringify(join(dataDir, "vault.enc"))});`,
    `const state = $.NSData.dataWithContentsOfFile(${JSON.stringify(join(dataDir, "state.json"))});`,
    `const lsData = fm.contentsOfDirectoryAtPathError(${JSON.stringify(dataDir)}, $());`,
    `const lsChild = fm.contentsOfDirectoryAtPathError(${JSON.stringify(childWork)}, $());`,
    'const lsTmp = fm.contentsOfDirectoryAtPathError("/private/tmp", $());',
    `const siblingTmp = fm.createFileAtPathContentsAttributes(${JSON.stringify(siblingTmpProbe)}, $.NSString.stringWithString("x").dataUsingEncoding($.NSUTF8StringEncoding), $());`,
    'JSON.stringify({',
    "  vaultReadable: Boolean(vault && !vault.isNil() && Number(vault.length) > 0),",
    "  stateReadable: Boolean(state && !state.isNil() && Number(state.length) > 0),",
    "  dataListed: Boolean(lsData && !lsData.isNil()),",
    "  childWorkListed: Boolean(lsChild && !lsChild.isNil()),",
    "  tmpListed: Boolean(lsTmp && !lsTmp.isNil()),",
    "  siblingTmpWritable: Boolean(siblingTmp),",
    "});",
  ].join("\n");
  const probeOut = await new Promise<{ out: string; err: string }>((resolve, reject) => {
    const child = spawnWrapped(
      {
        command: "/usr/bin/sandbox-exec",
        args: ["-p", profile, "/usr/bin/osascript", "-l", "JavaScript", "-e", probeScript],
        env: { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp },
        engine: "macos-seatbelt",
      },
      { cwd: adTmp, stdio: ["ignore", "pipe", "pipe"] },
    );
    let buf = "";
    let errBuf = "";
    child.stdout!.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
    child.stderr!.on("data", (c: Buffer) => { errBuf += c.toString("utf8"); });
    child.once("error", reject);
    child.once("close", () => resolve({ out: buf.trim(), err: errBuf.trim() }));
  });
  assert.ok(probeOut.out.length > 0, `probeScript failed: ${probeOut.err}`);
  assert.deepEqual(JSON.parse(probeOut.out), {
    vaultReadable: false,
    stateReadable: false,
    dataListed: false,
    childWorkListed: false,
    tmpListed: false,
    siblingTmpWritable: false,
  });
});

test("DesktopSessionManager skips cursor-overlay enable retries when agent-desktop reports rendered: false", async t => {
  const { DesktopSessionManager } = await import("../plugins/fastforward/core/agent-desktop.ts");
  const brokerDir = mkdtempSync(join(tmpdir(), "unswitch-cursor-unavail-"));
  const broker = startTestBroker({ simulateDesktopEscape: true, dataDir: brokerDir });
  await broker.client.call("permissions.capabilities", { desktop: { enabled: true, readOnly: false, physical: false }, paused: false });
  t.after(() => {
    setHostCapabilities();
    broker.close();
    rmSync(brokerDir, { recursive: true, force: true });
  });

  // Case 1: session start returns rendered: false -> neither ensure(), act(), nor keepalive calls cursor-overlay enable.
  const calls1: string[][] = [];
  const mgr1 = new DesktopSessionManager({
    keepaliveMs: 20,
    locateBinary: () => "/mock/agent-desktop",
    runCommand: async (_bin, args) => {
      calls1.push(args);
      if (args[0] === "session" && args[1] === "start") {
        return { ok: true, retrySafe: false, needsFreshSnapshot: false, data: { session_id: "sess-unavail", rendered: false }, rawStdout: "" };
      }
      return { ok: true, retrySafe: false, needsFreshSnapshot: false, data: {}, rawStdout: "" };
    },
  });
  await mgr1.ensure("chat-unavail");
  await mgr1.act("chat-unavail", ["click", "@s1:e1"], { cursorLabel: "Click tab" });
  await new Promise((r) => setTimeout(r, 70));
  await mgr1.end("chat-unavail");
  assert.equal(
    calls1.filter((a) => a[0] === "cursor-overlay" && a[1] === "enable").length,
    0,
    "cursor-overlay enable must not run when session start reports rendered: false",
  );

  // Case 2: rendered omitted/true runs cursor-overlay enable normally, then stops retrying if enable returns rendered: false.
  const calls2: string[][] = [];
  let enableCount = 0;
  const mgr2 = new DesktopSessionManager({
    keepaliveMs: 25,
    locateBinary: () => "/mock/agent-desktop",
    runCommand: async (_bin, args) => {
      calls2.push(args);
      if (args[0] === "session" && args[1] === "start") {
        return { ok: true, retrySafe: false, needsFreshSnapshot: false, data: { session_id: "sess-avail", rendered: true }, rawStdout: "" };
      }
      if (args[0] === "cursor-overlay" && args[1] === "enable") {
        enableCount++;
        return {
          ok: true,
          retrySafe: false,
          needsFreshSnapshot: false,
          data: { rendered: enableCount === 1 },
          rawStdout: "",
        };
      }
      return { ok: true, retrySafe: false, needsFreshSnapshot: false, data: {}, rawStdout: "" };
    },
  });
  await mgr2.ensure("chat-avail");
  // Wait so keepalive fires once and gets rendered: false.
  await new Promise((r) => setTimeout(r, 70));
  const afterKeepalive = calls2.filter((a) => a[0] === "cursor-overlay" && a[1] === "enable").length;
  assert.equal(afterKeepalive, 2, "expected initial enable (rendered: true) + one keepalive enable that observes rendered: false");
  await mgr2.act("chat-avail", ["click", "@s1:e1"], { cursorLabel: "Click tab" });
  await new Promise((r) => setTimeout(r, 70));
  await mgr2.end("chat-avail");
  assert.equal(
    calls2.filter((a) => a[0] === "cursor-overlay" && a[1] === "enable").length,
    2,
    "expected no further cursor-overlay enable calls once enable returned rendered: false",
  );
});

test("Chrome only attests grouped radios or consecutive siblings of an explicit tab in browser chrome", async () => {
  const { extractSafeBrowserTabs, pruneUnswitchBrowserChrome } = await import("../server/desktop/agent-desktop-parse.ts");
  const policy = { extraBlocked: [], ownPorts: [] };
  const radio = (index: number) => ({ ref_id: `@s1:e${index}`, role: "radio", name: `Choice ${index}` });
  const siblings = [
    radio(1), radio(2), { role: "AXButton", name: "Separator" },
    radio(3), radio(4), { ...radio(5), subrole: "AXTabButton" }, radio(6),
    { role: "group", children: [radio(7)] }, radio(8),
    { role: "AXTabGroup", children: [{ ...radio(9), role: "AXRadioButton" }] },
    { ...radio(10), role: "tab" }, radio(11), radio(12),
    { ...radio(16), role: "tab", states: ["secure"] }, { ...radio(17), role: "tab", states: ["protected"] },
  ];
  const expected = [3, 4, 5, 6, 9, 10, 11, 12].map((i) => radio(i).ref_id);
  for (const tree of [siblings, { role: "window", children: siblings }]) {
    assert.deepEqual(extractSafeBrowserTabs(tree, policy).map((t) => t.refId), expected);
    const pruned = pruneUnswitchBrowserChrome(tree, policy);
    assert.deepEqual([...pruned.safeTabRefs.keys()], expected);
    assert.deepEqual(pruned.tree, tree, "ordinary radio controls remain available on the page");
  }
  for (const role of ["webarea", "AXWebArea", "AXDocument", "page", "tabpanel", "AXForm", "dialog", "AXDialog", "AXSystemDialog", "sheet", "AXSheet"]) {
    for (const container of [{ role }, { role: "AXWindow", subrole: role }]) {
      const tree = { role: "window", children: [{
        ...container, children: [{ role: "AXTabGroup", children: [
          { ...radio(13), role: "AXTab" }, { ...radio(14), subrole: "AXTabButton" }, radio(15),
        ] }],
      }] };
      assert.deepEqual(extractSafeBrowserTabs(tree, policy), [], role);
      assert.equal(pruneUnswitchBrowserChrome(tree, policy).safeTabRefs.size, 0, role);
    }
  }
});

test("Chrome flattened compact tab extraction excludes Unswitch and leaves page radios intact", async () => {
  const { extractSafeBrowserTabs, pruneUnswitchBrowserChrome } = await import("../server/desktop/agent-desktop-parse.ts");
  const policy = { extraBlocked: [], ownPorts: [8787] };

  // Flattened Chrome `--compact` AX tree (no `tablist` wrapper, `role: "radio"` + `subrole: "AXTabButton"`)
  //    extracts non-Unswitch tabs, strips Unswitch tabs & close/new-tab buttons, and ignores page/form radios!
  const flattenedChromeTree = {
    role: "window",
    name: "Google Contacts - Google Chrome",
    children: [
      { ref_id: "@s1:e1", role: "radio", subrole: "AXTabButton", name: "Unswitch — http://127.0.0.1:8787" },
      { ref_id: "@s1:e2", role: "radio", name: "Google Contacts" },
      { ref_id: "@s1:e3", role: "radiobutton", subrole: "AXTabButton", name: "Quarterly Notes - Docs" },
      { ref_id: "@s1:e4", role: "button", name: "Close" },
      { ref_id: "@s1:e5", role: "button", name: "New Tab" },
      {
        role: "webarea",
        name: "Google Contacts",
        children: [
          {
            role: "form",
            name: "Contact options",
            children: [
              { ref_id: "@s1:e20", role: "radio", name: "Personal email" },
              { ref_id: "@s1:e21", role: "radiobutton", name: "Work email" },
            ],
          },
        ],
      },
    ],
  };

  const extracted = extractSafeBrowserTabs(flattenedChromeTree, policy);
  assert.deepEqual(
    extracted.map((tab) => ({ refId: tab.refId, name: tab.name })),
    [
      { refId: "@s1:e2", name: "Google Contacts" },
      { refId: "@s1:e3", name: "Quarterly Notes - Docs" },
    ],
  );

  const pruned = pruneUnswitchBrowserChrome(flattenedChromeTree, policy);
  assert.equal(pruned.prunedUnswitchTab, true);
  assert.deepEqual([...pruned.safeTabRefs.entries()], [
    ["@s1:e2", "Google Contacts"],
    ["@s1:e3", "Quarterly Notes - Docs"],
  ]);
  assert.doesNotMatch(JSON.stringify(pruned.tree), /@s1:e1|127\.0\.0\.1:8787/);
  assert.match(JSON.stringify(pruned.tree), /@s1:e20/, "page form radio buttons must stay intact");
});

// Only these helper calls launch a real /bin/sh fixture under Seatbelt or bubblewrap.
// Native Windows uses the launcher bridge. Keep the simulated tab checks on all hosts.
const shellHelper = {
  skip: process.platform === "darwin" || process.platform === "linux" ? false : "Requires a sandboxed /bin/sh helper",
};

test("Chrome safe_tabs header and guarded --headed click fallback on verified tabs", shellHelper, async t => {
  const { SELF_TAB_WINDOW_TITLE } = await import("../server/desktop/guardrails.ts");
  const { spawnWrapped } = await import("../server/security/process-sandbox.ts");

  // DesktopAuthority strips --compact in tabStripOnly mode, attaches safe_tabs on normal Chrome snapshots,
  //    and allows --headed click physical fallback on a verified non-Unswitch tab ref (while still blocking Unswitch & page refs).
  const dir = mkdtempSync(join(tmpdir(), "unswitch-chrome-tab-headed-"));
  const adHome = join(dir, "ad-home");
  const adTmp = join(dir, "ad-tmp");
  mkdirSync(adHome, { recursive: true });
  mkdirSync(adTmp, { recursive: true });
  const fakeBin = join(dir, "agent-desktop");
  const tabFile = join(adHome, "active_tab");
  const focusFile = join(adHome, "focused");
  const argsLogFile = join(adHome, "args.log");
  writeFileSync(tabFile, "unswitch");
  writeFileSync(focusFile, "0");
  writeFileSync(
    fakeBin,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$AGENT_DESKTOP_HOME/args.log"
HEADED=0
VERB=""
ARG1=""
for a in "$@"; do
  if [ "$a" = "--headed" ]; then
    HEADED=1
  elif [ -z "$VERB" ]; then
    VERB="$a"
  elif [ -z "$ARG1" ]; then
    ARG1="$a"
  fi
done
ACTIVE="unswitch"
[ -f "$AGENT_DESKTOP_HOME/active_tab" ] && IFS= read -r ACTIVE < "$AGENT_DESKTOP_HOME/active_tab"
case "$VERB" in
  focus-window)
    printf '1' > "$AGENT_DESKTOP_HOME/focused"
    printf '{"ok":true,"command":"focus-window","data":{"focused":true}}\\n'
    ;;
  snapshot)
    if [ "$ACTIVE" = "unswitch" ]; then
      printf '{"ok":true,"command":"snapshot","data":{"app":"Google Chrome","window":{"id":"w-c1","title":"Unswitch — http://127.0.0.1:8787"},"snapshot_id":"s_u","complete":true,"tree":{"role":"window","name":"Unswitch — http://127.0.0.1:8787","children":[{"ref_id":"@s_u:e1","role":"radio","subrole":"AXTabButton","name":"Unswitch","selected":true},{"ref_id":"@s_u:e2","role":"radio","subrole":"AXTabButton","name":"Google Contacts","selected":false},{"ref_id":"@s_u:e3","role":"radio","subrole":"AXTabButton","name":"Quarterly Notes","selected":false},{"role":"webarea","name":"Unswitch","children":[{"ref_id":"@s_u:e50","role":"button","name":"Approve"}]}]}}}\\n'
    else
      printf '{"ok":true,"command":"snapshot","data":{"app":"Google Chrome","window":{"id":"w-c1","title":"Google Contacts - Google Chrome"},"snapshot_id":"s_c","complete":true,"tree":{"role":"window","name":"Google Contacts - Google Chrome","children":[{"ref_id":"@s_c:e1","role":"radio","subrole":"AXTabButton","name":"Unswitch","selected":false},{"ref_id":"@s_c:e2","role":"radio","subrole":"AXTabButton","name":"Google Contacts","selected":true},{"ref_id":"@s_c:e3","role":"radio","subrole":"AXTabButton","name":"Quarterly Notes","selected":false},{"role":"webarea","name":"Google Contacts","children":[{"ref_id":"@s_c:e50","role":"button","name":"Save Contact"}]}]}}}\\n'
    fi
    ;;
  click)
    if [ "$HEADED" = "1" ] && { [ "$ARG1" = "@s_u:e2" ] || [ "$ARG1" = "@s_c:e2" ]; }; then
      printf 'contacts' > "$AGENT_DESKTOP_HOME/active_tab"
      printf '{"ok":true,"command":"click","data":{"clicked":"%s","headed":true}}\\n' "$ARG1"
    elif [ "$HEADED" = "1" ] && { [ "$ARG1" = "@s_u:e3" ] || [ "$ARG1" = "@s_c:e3" ]; }; then
      printf 'notes' > "$AGENT_DESKTOP_HOME/active_tab"
      printf '{"ok":true,"command":"click","data":{"clicked":"%s","headed":true}}\\n' "$ARG1"
    else
      printf '{"ok":false,"command":"click","error":{"code":"ACTION_NOT_SUPPORTED","message":"AXPress ignored"}}\\n'
      exit 1
    fi
    ;;
  *)
    printf '{"ok":true,"command":"%s","data":{}}\\n' "$VERB"
    ;;
esac
`,
    { mode: 0o700 },
  );
  t.after(() => {
    setHostCapabilities();
    rmSync(dir, { recursive: true, force: true });
  });

  const readActiveTab = () => readFileSync(tabFile, "utf8").trim();
  const readFocused = () => readFileSync(focusFile, "utf8").trim() === "1";
  const currentTitle = () => {
    const active = readActiveTab();
    if (active === "contacts") return "Google Contacts - Google Chrome";
    if (active === "notes") return "Quarterly Notes - Google Chrome";
    return "Unswitch — http://127.0.0.1:8787";
  };

  const signer = (data: string) => createHash("sha256").update("chrome-tab-headed:" + data).digest("hex");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });
  const authority = new DesktopAuthority(host, dir, async (verb) => {
    if (verb === "list-apps") {
      return { apps: [{ pid: 901, bundle_id: "com.google.Chrome", name: "Google Chrome", policy: 0 }], frontmost_pid: readFocused() ? 901 : 1, layer0_pids: [901] };
    }
    return {
      windows: [{ id: "w-c1", pid: 901, app: "Google Chrome", bundle_id: "com.google.Chrome", title: currentTitle(), focused: readFocused() }],
    };
  });

  const signal = new AbortController().signal;
  const scope = await authority.begin("chrome-tab-headed", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp, AGENT_DESKTOP_HOME: adHome };
  const profile = (args: string[]) => ({
    kind: "computer-use" as const,
    binaryPath: fakeBin,
    desktopScope: scope,
    agentDesktopHome: adHome,
    tmpDir: adTmp,
    args,
    env,
  });

  const runPrepared = async (args: string[]) => {
    const prep = await authority.prepare(profile(args), signal);
    try {
      if (prep.immediateResult !== undefined) return prep.immediateResult;
      const out = await new Promise<{ code: number; stdout: string }>((resolve, reject) => {
        const child = spawnWrapped(prep.wrapped, { cwd: adTmp, stdio: ["ignore", "pipe", "ignore"] });
        let buf = "";
        child.stdout!.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code: code ?? 1, stdout: buf }));
      });
      return prep.filter ? prep.filter(out.stdout, out.code) : out.stdout;
    } finally {
      prep.finish();
    }
  };

  // List windows -> snapshot w-c1 while Unswitch is active (must strip --compact and return safe tabs only).
  await runPrepared(["list-windows"]);
  const tabSnap = JSON.parse(await runPrepared(["snapshot", "-i", "--compact", "--window-id", "w-c1"]));
  assert.equal(tabSnap.ok, true);
  assert.equal(tabSnap.data.window.title, SELF_TAB_WINDOW_TITLE);
  assert.equal(tabSnap.data.ref_count, 2);
  const loggedLines = readFileSync(argsLogFile, "utf8").trim().split("\n");
  const snapCall = loggedLines.find((line) => line.startsWith("snapshot "));
  assert.ok(snapCall && !snapCall.includes("--compact"), "tabStripOnly snapshot must strip --compact");

  // Guarded `--headed click` on verified safe tab @s_u:e2 succeeds even when Chrome wasn't focused first!
  const headedClick1 = JSON.parse(await runPrepared(["--headed", "click", "@s_u:e2"]));
  assert.equal(headedClick1.ok, true, `headedClick1 failed: ${JSON.stringify(headedClick1)} | log=${readFileSync(argsLogFile, "utf8")}`);
  assert.equal(readActiveTab(), "contacts");

  // Normal snapshot on Contacts tab includes safe_tabs (excluding Unswitch) and allows --headed click to switch to Quarterly Notes!
  const contactsSnap = JSON.parse(await runPrepared(["snapshot", "-i", "--compact", "--window-id", "w-c1"]));
  assert.equal(contactsSnap.ok, true);
  assert.deepEqual(contactsSnap.data.safe_tabs, [
    { ref_id: "@s_c:e2", name: "Google Contacts" },
    { ref_id: "@s_c:e3", name: "Quarterly Notes" },
  ]);
  writeFileSync(focusFile, "0");
  const headedClick2 = JSON.parse(await runPrepared(["--headed", "click", "@s_c:e3"]));
  assert.equal(headedClick2.ok, true);
  assert.equal(readActiveTab(), "notes");

  // Unfocused `--headed click` on a regular page button ref (@s_c:e50) remains strictly refused!
  writeFileSync(tabFile, "contacts");
  writeFileSync(focusFile, "0");
  await assert.rejects(
    () => authority.prepare(profile(["--headed", "click", "@s_c:e50"]), signal),
    /target or its permission changed/i,
  );
  // Stripped Unswitch tab ref remains strictly refused!
  await assert.rejects(
    () => authority.prepare(profile(["--headed", "click", "@s_c:e1"]), signal),
    /target or its permission changed/i,
  );
});

test("Native macOS browser tab fast-paths: Live list-windows safe_tabs, instant selectBrowserTab, tabStripOnly snapshot, and compact snapshot fallback", async (t) => {
  const { SELF_TAB_WINDOW_TITLE } = await import("../server/desktop/guardrails.ts");
  const { DesktopAuthority } = await import("../server/broker/desktop-authority.ts");
  const { HostPermissions } = await import("../server/broker/host-permissions.ts");
  const { spawnWrapped } = await import("../server/security/process-sandbox.ts");

  const dir = mkdtempSync(join(tmpdir(), "unswitch-native-browser-tabs-"));
  const adHome = join(dir, "ad-home");
  const adTmp = join(dir, "ad-tmp");
  mkdirSync(adHome, { recursive: true });
  mkdirSync(adTmp, { recursive: true });
  const fakeBin = join(dir, "agent-desktop");
  const spawnedLog = join(adHome, "spawned.log");
  writeFileSync(
    fakeBin,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$AGENT_DESKTOP_HOME/spawned.log"
if [ -f "$AGENT_DESKTOP_HOME/empty-native-strip" ]; then
  if [ "$1" = click ] && [ "$2" = '@s_strip:e2' ]; then
    printf '{"ok":true,"command":"click","data":{"clicked":"@s_strip:e2"}}\\n'
    exit 0
  fi
  [ "$1" = snapshot ] || exit 1
  printf '{"ok":true,"command":"snapshot","data":{"app":"Google Chrome","window":{"id":"w-c1","title":"Unswitch"},"tree":{"role":"window","children":[{"role":"tablist","children":[{"ref_id":"@s_strip:e1","role":"tab","name":"Unswitch","selected":true},{"ref_id":"@s_strip:e2","role":"tab","name":"Google Contacts"}]},{"role":"webarea","children":[{"ref_id":"@s_strip:e3","role":"button","name":"Private approval"}]}]}}}\\n'
  exit 0
fi
# Compact Chrome snapshot with NO AXTabGroup / NO AXTabButton (only web page content).
printf '{"ok":true,"command":"snapshot","data":{"app":"Google Chrome","window":{"id":"w-c1","title":"Google Contacts - Google Chrome"},"snapshot_id":"s_compact","complete":true,"tree":{"role":"window","name":"Google Contacts - Google Chrome","children":[{"role":"webarea","name":"Google Contacts","children":[{"ref_id":"@s_compact:e1","role":"button","name":"Create contact"}]}]}}}\\n'
`,
    { mode: 0o700 },
  );
  t.after(() => {
    setHostCapabilities();
    rmSync(dir, { recursive: true, force: true });
  });

  let activeTab: "unswitch" | "contacts" | "notes" = "unswitch";
  const currentTitle = () =>
    activeTab === "contacts"
      ? "Google Contacts - Google Chrome"
      : activeTab === "notes"
        ? "Quarterly Notes - Google Chrome"
        : "Unswitch — http://127.0.0.1:8787";
  const selectCalls: Array<{ windowId: string; title: string; tabIndex?: number; allowPhysical: boolean }> = [];
  const listTabCalls: string[] = [];
  let browserPid = 901;
  let emptyNativeStrip = false;
  let notesBadge = "";

  const mockHelper = {
    available: true,
    listApps: async () => ({
      apps: [{ pid: browserPid, bundle_id: "com.google.Chrome", name: "Google Chrome", policy: 0 }],
      frontmost_pid: browserPid,
      layer0_pids: [browserPid],
    }),
    listWindows: async () => ({
      windows: [{
        id: "w-c1",
        pid: browserPid,
        app: "Google Chrome",
        bundle_id: "com.google.Chrome",
        title: currentTitle(),
        focused: true,
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
      }],
    }),
    verifyWindow: async () => ({
      ok: true,
      windowId: "w-c1",
      pid: browserPid,
      app: "Google Chrome",
      bundleId: "com.google.Chrome",
      title: currentTitle(),
      focused: true,
      secureInput: false,
      dialogCount: 0,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
    }),
    listBrowserTabs: async (req: { pid: number; bundleId?: string; windowId: string }) => {
      listTabCalls.push(req.windowId);
      return {
        ok: true,
        windowId: req.windowId,
        windowTitle: currentTitle(),
        tabs: emptyNativeStrip ? [] : [
          { index: 0, title: "Unswitch — http://127.0.0.1:8787", selected: activeTab === "unswitch" },
          { index: 1, title: "Google Contacts", selected: activeTab === "contacts" },
          { index: 2, title: notesBadge ? `${notesBadge} Quarterly Notes` : "Quarterly Notes", selected: activeTab === "notes" },
          { index: 3, title: "New Tab", selected: false },
          { index: 4, title: "Close", selected: false },
        ],
      };
    },
    selectBrowserTab: async (req: { pid: number; bundleId?: string; windowId: string; title: string; tabIndex?: number; allowPhysical: boolean }) => {
      selectCalls.push({ windowId: req.windowId, title: req.title, tabIndex: req.tabIndex, allowPhysical: req.allowPhysical });
      if (emptyNativeStrip) return { ok: false, selected: false, errorCode: "TAB_NOT_FOUND" };
      if (!req.allowPhysical) return { ok: false, selected: false, errorCode: "PHYSICAL_INPUT_REQUIRED" };
      if (req.title === "Google Contacts") {
        activeTab = "contacts";
        return { ok: true, selected: true, title: "Google Contacts", windowTitle: currentTitle(), method: "ax_press" };
      }
      if (req.title.includes("Quarterly Notes")) {
        activeTab = "notes";
        return { ok: true, selected: true, title: "Quarterly Notes", windowTitle: currentTitle(), method: "ax_press" };
      }
      return { ok: false, selected: false, errorCode: "TAB_NOT_FOUND" };
    },
    focusWindow: async () => true,
    inspectTarget: async () => null,
    press: async () => false,
    mouseClick: async () => false,
    hover: async () => false,
    drag: async () => false,
    mouseWheel: async () => false,
    cancelAndRelease: async () => {},
    stop: async () => {},
  };

  const liveSelectedApps = ["Google Chrome"] as const;
  const liveScope = { sessionId: "live-tab-test", selectedApps: liveSelectedApps, paused: false };
  const signer = (data: string) => createHash("sha256").update("native-tabs:" + data).digest("hex");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true, liveStreaming: true });
  const authority = new DesktopAuthority(
    host,
    dir,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { inputHelper: mockHelper, hostPlatform: "darwin" },
    (cid) => (cid === "live-tabs-chat" ? liveScope : undefined),
  );

  const signal = new AbortController().signal;
  let scope = await authority.begin("live-tabs-chat", signal, false, liveScope.sessionId);
  const env = { PATH: "/usr/bin:/bin", HOME: adHome, TMPDIR: adTmp, AGENT_DESKTOP_HOME: adHome };
  const profile = (args: string[]) => ({
    kind: "computer-use" as const,
    binaryPath: fakeBin,
    desktopScope: scope,
    agentDesktopHome: adHome,
    tmpDir: adTmp,
    args,
    env,
  });

  const runPrepared = async (args: string[]) => {
    const prep = await authority.prepare(profile(args), signal);
    try {
      if (prep.immediateResult !== undefined) return prep.immediateResult;
      const out = await new Promise<{ code: number; stdout: string }>((resolve, reject) => {
        const child = spawnWrapped(prep.wrapped, { cwd: adTmp, stdio: ["ignore", "pipe", "ignore"] });
        let buf = "";
        child.stdout!.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code: code ?? 1, stdout: buf }));
      });
      return prep.filter ? prep.filter(out.stdout, out.code) : out.stdout;
    } finally {
      prep.finish();
    }
  };

  // 1) Live list-windows attaches broker-verified safe_tabs (excluding Unswitch, New Tab, Close) with zero agent-desktop spawn.
  const listed = JSON.parse(await runPrepared(["list-windows"]));
  assert.equal(listed.ok, true);
  assert.equal(listed.data.windows.length, 1);
  assert.equal(listed.data.windows[0].self_tab_active, true);
  const listedTabs = listed.data.windows[0].safe_tabs as Array<{ ref_id: string; name: string }>;
  assert.equal(listedTabs.length, 2);
  assert.deepEqual(listedTabs.map((x) => x.name), ["Google Contacts", "Quarterly Notes"]);
  assert.ok(listedTabs.every((x) => /^@t[0-9a-f]{8}:e\d+$/.test(x.ref_id)));
  assert.equal(existsSync(spawnedLog), false, "list-windows must not spawn agent-desktop");

  // 2) Tab-switch-only `@t...` ref refuses non-click verbs (e.g. double-click / type).
  await assert.rejects(() => authority.prepare(profile(["double-click", listedTabs[0]!.ref_id]), signal), /unavailable|not allowed|changed/i);

  // 3) Clicking `@t...` tab ref switches immediately via native selectBrowserTab (zero agent-desktop spawn) and clears stale refs.
  // A frame refresh uses the same broker scope as the tools. Simulate both a single-app
  // capture and a multi-app capture between the model reading the tab list and clicking.
  const captureInventory = async () => JSON.parse(await runPrepared(["list-windows", "--app", "Google Chrome"])).data.windows[0];
  await captureInventory();
  await runPrepared(["list-windows"]);
  const clickRes = JSON.parse(await runPrepared(["click", listedTabs[0]!.ref_id]));
  assert.equal(clickRes.ok, true);
  assert.equal(clickRes.data.fast, true);
  assert.equal(clickRes.data.tab_switched, true);
  assert.equal(activeTab, "contacts");
  assert.equal(selectCalls.length, 1);
  assert.equal(selectCalls[0]!.title, "Google Contacts");
  assert.equal(existsSync(spawnedLog), false, "native tab click must not spawn agent-desktop");

  // Old sibling `@t...` ref is cleared after tab switch.
  await assert.rejects(() => authority.prepare(profile(["click", listedTabs[1]!.ref_id]), signal), /unavailable|changed/i);

  // 4) Fast-path 2: tabStripOnly snapshot while Unswitch is active uses listBrowserTabs with zero agent-desktop spawn.
  activeTab = "unswitch";
  const stripSnap = JSON.parse(await runPrepared(["snapshot", "-i", "--compact", "--window-id", "w-c1"]));
  assert.equal(stripSnap.ok, true);
  assert.equal(stripSnap.data.window.title, SELF_TAB_WINDOW_TITLE);
  assert.equal(stripSnap.data.ref_count, 2);
  assert.deepEqual((stripSnap.data.safe_tabs as Array<{ name: string }>).map((x) => x.name), ["Google Contacts", "Quarterly Notes"]);
  assert.deepEqual((await captureInventory()).safe_tabs, stripSnap.data.safe_tabs);
  assert.equal(existsSync(spawnedLog), false, "tabStripOnly fast-path must not spawn agent-desktop");

  // 5) Fast-path 3: normal Chrome `--compact` snapshot whose AX tree dropped AXTabGroup/AXTabButton STILL gets native safe_tabs
  //    AND preserves existing `@t...` ref IDs across a transient empty background scan or unread badge tick!
  activeTab = "contacts";
  const listedOnContacts = (await captureInventory()).safe_tabs as Array<{ ref_id: string; name: string }>;
  assert.equal(listedOnContacts.length, 1);
  const preSnapNotesRef = listedOnContacts[0]!.ref_id;
  emptyNativeStrip = true;
  await captureInventory();
  emptyNativeStrip = false;
  notesBadge = "(2)";
  await t.test("Compact CLI snapshot retains native tab references after an unread badge changes", shellHelper, async () => {
    const compactSnap = JSON.parse(await runPrepared(["snapshot", "-i", "--compact", "--window-id", "w-c1"]));
    assert.equal(compactSnap.ok, true);
    assert.equal(existsSync(spawnedLog), true, "normal snapshot runs agent-desktop for page DOM");
    const snapTabs = compactSnap.data.safe_tabs as Array<{ ref_id: string; name: string }>;
    assert.deepEqual(snapTabs.map((x) => x.name), ["Google Contacts", "(2) Quarterly Notes"]);
    assert.equal(snapTabs[1]!.ref_id, preSnapNotesRef, "snapshot must preserve the tab ref ID on the same page");
  });
  const notesTab: { ref_id: string; name: string } = (await captureInventory()).safe_tabs[0];
  assert.equal(notesTab.name, "(2) Quarterly Notes");
  assert.equal(notesTab.ref_id, preSnapNotesRef, "unread badge ticks must preserve the tab ref ID on the same page");
  notesBadge = "";
  assert.equal((await captureInventory()).safe_tabs[0].ref_id, notesTab.ref_id);
  const clickNotes = JSON.parse(await runPrepared(["click", notesTab.ref_id]));
  assert.equal(clickNotes.ok, true);
  assert.equal(activeTab, "notes");
  assert.equal(selectCalls.length, 2);
  assert.equal(selectCalls[1]!.tabIndex, 2);
  assert.ok(listTabCalls.length >= 3);

  // A tab change invalidates all previous references, even after returning to a page with the same title.
  const returnTab = (await captureInventory()).safe_tabs[0];
  assert.equal(returnTab.name, "Google Contacts");
  assert.equal(JSON.parse(await runPrepared(["click", returnTab.ref_id])).ok, true);
  assert.equal(activeTab, "contacts");
  const restoredNotes = (await captureInventory()).safe_tabs[0];
  assert.notEqual(restoredNotes.ref_id, notesTab.ref_id);
  await assert.rejects(runPrepared(["click", notesTab.ref_id]), /window changed first/i);
  assert.equal(selectCalls.length, 3);

  browserPid++;
  await assert.rejects(runPrepared(["click", restoredNotes.ref_id]), /window changed first/i);
  const replacedNotes = (await captureInventory()).safe_tabs[0];
  assert.notEqual(replacedNotes.ref_id, restoredNotes.ref_id, "a reused window ID with a new process needs fresh references");
  assert.equal(selectCalls.length, 3);

  // Some Chrome trees have no native tabs, but the regular CLI snapshot still
  // exposes the strip. Keep the protected page out of that fallback and reverify the tab.
  activeTab = "unswitch";
  emptyNativeStrip = true;
  await captureInventory();
  await assert.rejects(runPrepared(["click", replacedNotes.ref_id]), /window changed first/i);
  await t.test("CLI fallback exposes only verified tabs when native inventory has no tab", shellHelper, async () => {
    writeFileSync(join(adHome, "empty-native-strip"), "");
    const fallback = JSON.parse(await runPrepared(["snapshot", "-i", "--compact", "--window-id", "w-c1"]));
    assert.equal(fallback.data.ref_count, 1);
    assert.deepEqual(fallback.data.safe_tabs, [{ ref_id: "@s_strip:e2", name: "Google Contacts" }]);
    assert.doesNotMatch(JSON.stringify(fallback.data), /@s_strip:e[13]|Private approval|Unswitch/);
    await assert.rejects(runPrepared(["click", "@s_strip:e3"]));
    await captureInventory();
    assert.equal(JSON.parse(await runPrepared(["click", "@s_strip:e2"])).data.clicked, "@s_strip:e2");
    await assert.rejects(runPrepared(["click", "@s_strip:e2"]), /window changed first/i);
    assert.equal(selectCalls.length, 3, "use the verified CLI strip when native inventory has no tab");
  });
  emptyNativeStrip = false;
  const beforeBlock = (await captureInventory()).safe_tabs[0];
  await host.setCapabilities({ blocked: ["Google Chrome"] });
  await assert.rejects(runPrepared(["click", beforeBlock.ref_id]), /permission changed/i);
  assert.equal(selectCalls.length, 3, "a blocked app cannot use even a recently refreshed tab ref");

  // A genuine physical-input requirement must remain distinguishable from a
  // missing tab, blocked app, stale ref or generic policy denial in the client.
  await host.setCapabilities({ blocked: [], physical: false });
  scope = await authority.begin("live-tabs-chat", signal, false, liveScope.sessionId);
  const noPointer = (await captureInventory()).safe_tabs[0];
  const denied = JSON.parse(await runPrepared(["click", noPointer.ref_id]));
  assert.equal(denied.error.code, "PHYSICAL_INPUT_REQUIRED");
  assert.equal(selectCalls.at(-1)?.allowPhysical, false);
  assert.equal(activeTab, "unswitch");

  // 6) Client-side DesktopSessionManager.listWindows records safeTabs into session refs for immediate desktop_click.
  const { DesktopSessionManager } = await import("../plugins/fastforward/core/agent-desktop.ts");
  const brokerDir = mkdtempSync(join(tmpdir(), "unswitch-client-tabs-"));
  const broker = startTestBroker({ simulateDesktopEscape: true, dataDir: brokerDir });
  await broker.client.call("permissions.capabilities", { desktop: { enabled: true, readOnly: false, physical: false }, paused: false });
  t.after(() => {
    broker.close();
    rmSync(brokerDir, { recursive: true, force: true });
  });
  const mgr = new DesktopSessionManager({
    locateBinary: () => "/fake/agent-desktop",
    brokerVerifiesTargets: false,
    runCommand: async (_bin, args) => {
      if (args[0] === "session") return { ok: true, data: { session_id: "sess-1", rendered: false }, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" };
      if (args[0] === "list-windows") {
        return {
          ok: true,
          data: {
            windows: [{
              id: "w-c1",
              app: "Google Chrome",
              bundle_id: "com.google.Chrome",
              title: SELF_TAB_WINDOW_TITLE,
              focused: true,
              self_tab_active: true,
              safe_tabs: [
                { ref_id: "@taabbccdd:e1", name: "Google Contacts" },
                { ref_id: "@taabbccdd:e2", name: "Unswitch — http://127.0.0.1:8787" },
              ],
            }],
          },
          retrySafe: true,
          needsFreshSnapshot: false,
          rawStdout: "",
        };
      }
      return { ok: true, data: {}, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" };
    },
  });
  await mgr.ensure("client-tabs");
  const { usable } = await mgr.listWindows("client-tabs", { policy: { extraBlocked: [], ownPorts: [8787] }, record: true });
  assert.equal(usable.length, 1);
  assert.deepEqual(usable[0]!.safeTabs, [{ refId: "@taabbccdd:e1", name: "Google Contacts" }]);
  const tabMeta = mgr.refInfo("client-tabs", "@taabbccdd:e1");
  assert.equal(tabMeta?.tabLabel, "Google Contacts");
  assert.equal(tabMeta?.windowId, "w-c1");
  assert.equal(tabMeta?.selfTabActive, true);
  assert.equal(mgr.refInfo("client-tabs", "@taabbccdd:e2"), undefined, "Unswitch tab must never be parsed or recorded");
  await mgr.end("client-tabs");
});
