import { EventEmitter } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { checkWinBridgeContract, readWindowsLauncherSources } from "../scripts/win-bridge-contract-check.ts";
import { defaultAgentDesktopInstallCommand, detectHostPlatform } from "../shared/host-platform.ts";
import { ownPorts } from "../shared/brand.ts";
import {
  bundleIdsByPid,
  parseWindowList,
} from "../server/desktop/agent-desktop-parse.ts";
import { refreshDesktopLocation } from "../plugins/fastforward/core/agent-desktop-cli.ts";
import {
  appDisplayName,
  isBlockedAppName,
  isBrowserApp,
  normalizeAppName,
  SELF_TAB_WINDOW_TITLE,
} from "../server/desktop/guardrails.ts";
import { collectFallbackEpisodeDetailed, selectFallbackWindows } from "../plugins/fastforward/observer-bridge.ts";
import { DEFAULT_FASTFORWARD_SETTINGS } from "../plugins/fastforward/settings.ts";
import { _setBrokerClientForTest, type BrokerChildHandle, type BrokerClient } from "../server/broker/client.ts";
import { desktopScope } from "../server/broker/desktop-state.ts";
import { DesktopAuthority, DesktopEscapeMonitor } from "../server/broker/desktop-authority.ts";
import { inventoryError } from "../server/broker/desktop-inventory.ts";
import { HostPermissions, hostPromptCommand } from "../server/broker/host-permissions.ts";
import { detectLinuxDesktopSession, resolveInstalledLinuxApp } from "../server/broker/linux-desktop.ts";
import { windowsKeyringDriver } from "../server/store/keyring/windows.ts";
import { isLinuxBrowserClass, LinuxWindowOpacityController } from "../server/broker/linux-window-opacity.ts";
import {
  signWinHostEvent,
  signWinHostReply,
  verifyWinHostRequest,
  WIN_HOST_PREFIX,
  WinHostBridge,
  type WinHostRequestFrame,
} from "../server/broker/win-host-bridge.ts";

test("detectHostPlatform resolves darwin, win32, WSL Unswitch bridge, and native linux accurately", () => {
  assert.equal(detectHostPlatform("darwin", {}), "darwin");
  assert.equal(detectHostPlatform("win32", {}), "win32");
  assert.equal(detectHostPlatform("linux", {}), "linux");
  assert.equal(detectHostPlatform("linux", { WSL_DISTRO_NAME: "Unswitch" }), "win32");
  assert.equal(detectHostPlatform("linux", { UNSWITCH_WIN_HOST_BRIDGE: "1" }), "win32");
  assert.equal(detectHostPlatform("linux", { UNSWITCH_HOST_PLATFORM: "win32" }), "win32");
  assert.equal(detectHostPlatform("linux", { UNSWITCH_HOST_PLATFORM: "invalid" }), "linux");

  assert.equal(defaultAgentDesktopInstallCommand("darwin"), "brew install vercel-labs/tap/agent-desktop");
  assert.equal(defaultAgentDesktopInstallCommand("win32"), "npm install -g agent-desktop");
  assert.equal(defaultAgentDesktopInstallCommand("linux"), "npm install -g agent-desktop");
});

test("WinHostBridge authenticates RPCs, delivers hardware_escape and fastforward_hotkey, and rejects forged frames or replayed seq", async () => {
  const secret = "ab".repeat(32);
  const hostToBroker = new PassThrough();
  const brokerToHost = new PassThrough();
  let stopped = 0;
  const hotkeys: string[] = [];
  const monitor = new DesktopEscapeMonitor(() => {
    stopped++;
  });
  const bridge = new WinHostBridge({
    secret,
    input: hostToBroker,
    output: brokerToHost,
    onEvent: (evt) => {
      monitor.observe(bridge, evt);
      if (evt.event === "fastforward_hotkey") hotkeys.push(evt.hotkey ?? "");
    },
  });

  const receivedOps: WinHostRequestFrame[] = [];
  let lineBuf = "";
  brokerToHost.on("data", (chunk: Buffer | string) => {
    lineBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl = lineBuf.indexOf("\n");
    while (nl !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      nl = lineBuf.indexOf("\n");
      if (!line.startsWith(WIN_HOST_PREFIX)) continue;
      const req = JSON.parse(line.slice(WIN_HOST_PREFIX.length)) as WinHostRequestFrame;
      assert.equal(verifyWinHostRequest(secret, req), true);
      receivedOps.push(req);
      const args = JSON.parse(req.body) as Record<string, unknown>;
      const reply = (ok: boolean, payload: Record<string, unknown>) => {
        const body = JSON.stringify(payload);
        const mac = signWinHostReply(secret, req.id, ok, body);
        hostToBroker.write(JSON.stringify({ type: "reply", id: req.id, ok, body, mac }) + "\n");
      };

      if (req.op === "confirm") {
        // First inject a forged reply with bad MAC (must be ignored), then send the valid one.
        const badBody = JSON.stringify({ confirmed: false });
        hostToBroker.write(JSON.stringify({ type: "reply", id: req.id, ok: true, body: badBody, mac: "00".repeat(32) }) + "\n");
        reply(true, { confirmed: String(args.message).includes("Allow") });
      } else if (req.op === "agent_desktop_locate") {
        reply(true, { path: "C:\\Users\\alice\\AppData\\Local\\Unswitch\\bin\\agent-desktop.exe" });
      } else if (req.op === "agent_desktop_exec") {
        reply(true, {
          code: 0,
          stdoutB64: Buffer.from(JSON.stringify({ ok: true, data: { stdinEcho: args.stdinB64 ?? null } }), "utf8").toString("base64"),
          stderrB64: "",
          timedOut: false,
        });
      } else if (req.op === "lookup_app") {
        reply(true, { app: "Notepad", bundleId: "win:notepad" });
      } else if (req.op === "launch_app") {
        reply(true, { ok: true });
      } else if (req.op === "escape_watch") {
        const evtBody = JSON.stringify({ ready: true });
        hostToBroker.write(
          JSON.stringify({
            type: "event",
            event: "hardware_escape_state",
            seq: 1,
            body: evtBody,
            mac: signWinHostEvent(secret, 1, "hardware_escape_state", evtBody),
          }) + "\n",
        );
        reply(true, { ready: true });
      } else if (req.op === "hotkey_watch") {
        reply(true, { ready: Boolean(args.active) });
      } else if (req.op === "focus_unswitch") {
        reply(true, { focused: true });
      }
    }
  });

  assert.equal(await bridge.confirm("Allow Notepad access?", "Unswitch permissions"), true);
  assert.equal(await bridge.locateAgentDesktop(), "C:\\Users\\alice\\AppData\\Local\\Unswitch\\bin\\agent-desktop.exe");
  const execRes = await bridge.execAgentDesktop({
    args: ["list-windows"],
    stdinB64: Buffer.from("hello").toString("base64"),
    timeoutMs: 5000,
    maxBytes: 1024 * 1024,
  });
  assert.equal(execRes.code, 0);
  assert.equal(JSON.parse(execRes.stdout).data.stdinEcho, Buffer.from("hello").toString("base64"));
  assert.deepEqual(await bridge.lookupApp("Notepad"), { app: "Notepad", bundleId: "win:notepad" });
  await bridge.launchApp("win:notepad");

  assert.equal(await bridge.setEscapeWatch(true), true);
  assert.equal(monitor.ready, true);
  assert.equal(await bridge.setHotkeyWatch(true, true), true);
  assert.equal(await bridge.focusUnswitch(), true);

  const hotkeyBody = JSON.stringify({ hotkey: "alt-shift-f" });
  hostToBroker.write(
    JSON.stringify({
      type: "event",
      event: "fastforward_hotkey",
      seq: 3,
      body: hotkeyBody,
      mac: signWinHostEvent(secret, 3, "fastforward_hotkey", hotkeyBody),
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(hotkeys, ["alt-shift-f"]);

  // Forged and replayed escape events must be ignored.
  const pressBody = JSON.stringify({ pressed: true });
  hostToBroker.write(
    JSON.stringify({ type: "event", event: "hardware_escape", seq: 4, body: pressBody, mac: "ff".repeat(32) }) + "\n",
  );
  hostToBroker.write(
    JSON.stringify({
      type: "event",
      event: "hardware_escape",
      seq: 2,
      body: pressBody,
      mac: signWinHostEvent(secret, 2, "hardware_escape", pressBody),
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(stopped, 0);

  // Valid event with strictly monotonic seq > 3 triggers emergency stop.
  hostToBroker.write(
    JSON.stringify({
      type: "event",
      event: "hardware_escape",
      seq: 4,
      body: pressBody,
      mac: signWinHostEvent(secret, 4, "hardware_escape", pressBody),
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(stopped, 1);

  bridge.close();
  assert.equal(bridge.connected, false);
  assert.equal(monitor.ready, false);
  await assert.rejects(() => bridge.confirm("after close", "Unswitch"), /not connected/i);
  assert.equal(receivedOps.length, 8);
});

test("Windows storage RPCs require authenticated, well-formed device keys and full recovery confirmation", async (t) => {
  const secret = "ab".repeat(32);
  const input = new PassThrough();
  const output = new PassThrough();
  const bridge = new WinHostBridge({ secret, input, output });
  t.after(() => bridge.close());
  const slot = "cd".repeat(16);
  const key = "12".repeat(32);
  const code = "ef".repeat(32);
  const requests: WinHostRequestFrame[] = [];
  let response = { key, code };
  output.on("data", (data: Buffer) => {
    const frame = JSON.parse(data.toString().slice(WIN_HOST_PREFIX.length)) as WinHostRequestFrame;
    assert.ok(verifyWinHostRequest(secret, frame));
    requests.push(frame);
    for (const signed of [false, true]) {
      const body = JSON.stringify(signed ? response : { key: "ff".repeat(32), code: "ff".repeat(32) });
      const mac = signed ? signWinHostReply(secret, frame.id, true, body) : "00".repeat(32);
      input.write(JSON.stringify({ type: "reply", id: frame.id, ok: true, body, mac }) + "\n");
    }
  });
  await assert.rejects(bridge.storageSlot("../" + slot, true), /Invalid/);
  await assert.rejects(bridge.storageSlot(slot.toUpperCase(), true), /Invalid/);
  await assert.rejects(bridge.storageRecovery(code.slice(2), 0), /Invalid/);
  await assert.rejects(bridge.storageRecovery(null, -1), /Invalid/);
  assert.equal(requests.length, 0);
  const opened = await bridge.storageSlot(slot, false);
  assert.equal(opened.key.toString("hex"), key);
  assert.equal(opened.status.backend, "windows-dpapi");
  assert.equal(await bridge.storageRecovery(code, 1234), code);
  assert.equal(await bridge.storageRecovery(null, 0), code);
  assert.deepEqual(requests.map(req => [req.op, JSON.parse(req.body)]), [
    ["storage_slot", { slot, create: false }],
    ["storage_recovery", { offer: code, bytes: 1234 }],
    ["storage_recovery", { offer: null, bytes: 0 }],
  ]);
  response = { key: key.slice(1), code: key };
  await assert.rejects(bridge.storageSlot(slot, true), /Invalid/);
  await assert.rejects(bridge.storageRecovery(code, 0), /confirmation failed/);
});

test("Windows launcher and installers preserve device keys and the legacy key", () => {
  const src = readWindowsLauncherSources(process.cwd())!.combined;
  assert.doesNotMatch(src, /LoadOrCreateMasterKeyHex|WriteOwnerOnlyFileAtomic\(DpapiKeyFile|NoteLog\(e\.Data\)/);
  assert.match(src, /LoadLegacyMasterKeyHex\(\)[^}]*ReadProtectedKey\(DpapiKeyFile, null\)/);
  assert.match(src, /catch \(FileNotFoundException\) \{ return ""; \}/);
  assert.match(src, /FileMode\.CreateNew,[\s\S]*BuildOwnerOnlyFileSecurity\(owner\)[\s\S]*file\.Flush\(true\)/);
  assert.match(src, /ConstantTimeEquals\(key, saved\)/);
  assert.match(src, /ConstantTimeEquals\(offer, code\)/);
  assert.ok(src.indexOf('op == "storage_slot"') > src.indexOf("ConstantTimeEquals(mac, expected)"));
  const installer = fs.readFileSync("install.ps1", "utf8");
  assert.match(installer, /Test-ExistingWindowsKeys[\s\S]*storage-keys[\s\S]*--import Unswitch/);
  assert.doesNotMatch(installer, /Remove-Item[^\n]*(?:\.vhdx|\.dpapi|storage-keys)/);
  const wrapper = fs.readFileSync("packaging/windows/unswitch.ps1", "utf8");
  assert.match(wrapper, /storage purge/);
  assert.doesNotMatch(wrapper, /--unregister|Remove-Item -\w+ \$appData -Recurse/);
});

test("hostPromptCommand handles win32 native prompts and WSL missing-launcher guidance", () => {
  const winPlan = hostPromptCommand("win32", { SystemRoot: "C:\\Windows" }, false, "Enable Computer Use?", "Unswitch permissions");
  assert.equal(winPlan.kind, "exec");
  assert.equal(winPlan.command, path.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  assert.ok(winPlan.args.includes("-EncodedCommand"));
  assert.ok(winPlan.stdin?.includes(Buffer.from("Enable Computer Use?", "utf8").toString("base64")));

  const wslUnavailable = hostPromptCommand(
    "linux",
    { WSL_DISTRO_NAME: "Unswitch" },
    false,
    "Enable Computer Use?",
    "Unswitch permissions",
    false,
    false,
  );
  assert.equal(wslUnavailable.kind, "unavailable");
  assert.match(wslUnavailable.reason, /Start Menu/i);
});

test("detectLinuxDesktopSession and resolveInstalledLinuxApp check session state and block terminals", () => {
  const waylandAtSpi = detectLinuxDesktopSession(
    { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
    (p) => p === "/run/user/1000/wayland-0" || p === "/run/user/1000/at-spi/bus_0",
  );
  assert.deepEqual(waylandAtSpi, { available: true, backend: "wayland", atSpiAvailable: true });

  const headless = detectLinuxDesktopSession({}, () => false);
  assert.deepEqual(headless, { available: false, backend: "none", atSpiAvailable: false });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-linux-apps-"));
  try {
    fs.writeFileSync(
      path.join(dir, "org.libreoffice.Calc.desktop"),
      "[Desktop Entry]\nType=Application\nName=LibreOffice Calc\nExec=libreoffice --calc %U\n",
    );
    fs.writeFileSync(
      path.join(dir, "org.gnome.Terminal.desktop"),
      "[Desktop Entry]\nType=Application\nName=Terminal\nExec=gnome-terminal\nTerminal=false\n",
    );
    fs.writeFileSync(
      path.join(dir, "htop.desktop"),
      "[Desktop Entry]\nType=Application\nName=Htop\nExec=htop\nTerminal=true\n",
    );

    assert.deepEqual(resolveInstalledLinuxApp("LibreOffice Calc", [], { dirs: [dir] }), {
      app: "LibreOffice Calc",
      bundleId: "org.libreoffice.Calc",
    });
    assert.equal(resolveInstalledLinuxApp("Terminal", [], { dirs: [dir] }), null);
    assert.equal(resolveInstalledLinuxApp("Htop", [], { dirs: [dir] }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("non-macOS parseWindowList supports UIA/AT-SPI windows while blocking Windows/Linux terminals and preserving macOS strictness", () => {
  const policy = { extraBlocked: [], ownPorts: ownPorts() };
  const raw = {
    windows: [
      { id: "w-1", app: "EXCEL.EXE", pid: 101, title: "Budget.xlsx - Excel", focused: true },
      { id: "w-2", app: "msedge.exe", pid: 102, title: "Quarterly Report - Microsoft Edge" },
      { id: "w-3", app: "WindowsTerminal.exe", pid: 103, title: "PowerShell 7" },
      { id: "w-4", app: "gnome-terminal", pid: 104, title: "bash" },
      { id: "w-5", app: "LibreOffice Calc", pid: 105, title: "Sheet1 — LibreOffice Calc" },
    ],
  };
  const owners = bundleIdsByPid({
    apps: [
      { pid: 101, name: "EXCEL.EXE", exe: "EXCEL.EXE" },
      { pid: 103, name: "WindowsTerminal.exe" },
    ],
  });

  const winParsed = parseWindowList(raw, policy, owners, { allowNonMacFallback: true });
  assert.equal(winParsed[0]?.blocked, false);
  assert.equal(winParsed[0]?.bundleId, "EXCEL.EXE");
  assert.equal(winParsed[1]?.blocked, false);
  assert.equal(winParsed[1]?.bundleId, "app:msedge");
  assert.equal(winParsed[2]?.blocked, true);
  assert.equal(winParsed[3]?.blocked, true);
  assert.equal(winParsed[4]?.blocked, false);
  assert.equal(winParsed[4]?.bundleId, "app:libreoffice calc");

  // Strict macOS mode still blocks entries without explicit bundle_id/owner match.
  const macStrict = parseWindowList([{ id: "m-1", app: "Notes", pid: 999, title: "Secret" }], policy, new Map(), {
    allowNonMacFallback: false,
  });
  assert.equal(macStrict[0]?.blocked, true);

  assert.equal(appDisplayName("EXCEL.EXE"), "EXCEL");
  assert.equal(normalizeAppName("C:\\Program Files\\Microsoft Office\\EXCEL.EXE"), "excel");
  assert.equal(isBrowserApp("msedge.exe", "app:msedge"), true);
  assert.equal(isBrowserApp("google-chrome", "app:google chrome"), true);
  assert.equal(isBlockedAppName("powershell.exe"), true);
  assert.equal(isBlockedAppName("taskmgr.exe"), true);
  assert.equal(isBlockedAppName("seahorse"), true);

  assert.match(inventoryError("list-windows", "PERM_DENIED", "win32"), /Windows denied UI Automation/);
  assert.match(inventoryError("list-windows", "PERM_DENIED", "linux"), /AT-SPI2/);
  assert.match(inventoryError("list-windows", "PERM_DENIED", "darwin"), /macOS denied access/);
});

test("Windows Launcher.cs presents a visible topmost confirmation dialog and assigns wslProcess before reading output", () => {
  const loaded = readWindowsLauncherSources(process.cwd());
  assert.ok(loaded, "Expected Windows launcher sources");
  const src = loaded.combined;
  assert.match(src, /ShowInTaskbar\s*=\s*true/);
  assert.match(src, /TopMost\s*=\s*true/);
  assert.match(src, /FlashWindowEx/);
  assert.match(src, /Screen\.FromPoint/);
  assert.match(src, /Text\s*=\s*"Allow"/);
  assert.match(src, /Text\s*=\s*"Cancel"/);

  const procAssignIdx = src.indexOf("wslProcess = proc;");
  const beginOutputIdx = src.indexOf("proc.BeginOutputReadLine();");
  assert.ok(procAssignIdx !== -1 && beginOutputIdx !== -1 && procAssignIdx < beginOutputIdx);
  assert.match(src, /RegisterHotKey/);
  assert.match(src, /op == "hotkey_watch"/);
  assert.match(src, /op == "focus_unswitch"/);
  assert.match(src, /0x46/);
  const hotkeyMsgIdx = src.indexOf("msg.message == 0x0312");
  const sendHotkeyIdx = src.indexOf('SendEvent("fastforward_hotkey"');
  assert.ok(hotkeyMsgIdx !== -1 && sendHotkeyIdx > hotkeyMsgIdx);
  const betweenHotkeyAndSend = src.slice(hotkeyMsgIdx, sendHotkeyIdx);
  assert.equal(betweenHotkeyAndSend.includes("FocusUnswitchBrowserWindow"), false);
});

test("selectFallbackWindows and collectFallbackEpisodeDetailed skip focused Unswitch browser windows and capture other open apps", async (t) => {
  assert.deepEqual(
    selectFallbackWindows(
      [
        { id: "w-chrome-self", app: "chrome.exe", focused: true, selfTabActive: true },
        { id: "w-excel", app: "EXCEL.EXE", focused: false, selfTabActive: false },
        { id: "w-notepad", app: "notepad.exe", focused: false, selfTabActive: false },
      ],
      2,
    ).map((w) => w.id),
    ["w-excel", "w-notepad"],
  );

  const prevPlatform = process.env.UNSWITCH_HOST_PLATFORM;
  process.env.UNSWITCH_HOST_PLATFORM = "win32";
  t.after(() => {
    if (prevPlatform === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
    else process.env.UNSWITCH_HOST_PLATFORM = prevPlatform;
  });

  const makeMockChild = (payload: Record<string, unknown>): BrokerChildHandle => {
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    stdout.once("end", () => {
      emitter.emit("close", 0);
    });
    setTimeout(() => {
      stdout.end(JSON.stringify(payload) + "\n");
      stderr.end();
    }, 0);
    return Object.assign(emitter, {
      pid: 4242,
      stdout,
      stderr,
      stdin,
      kill: () => true,
    }) as unknown as BrokerChildHandle;
  };

  let windowsPayload: Record<string, unknown> = {
    windows: [
      { id: "w-chrome", app: "chrome.exe", bundle_id: "win:chrome", title: SELF_TAB_WINDOW_TITLE, focused: true, self_tab_active: true },
      { id: "w-notepad", app: "notepad.exe", bundle_id: "win:notepad", title: "Notes.txt - Notepad", focused: false },
    ],
  };
  const snapshottedWindowIds: string[] = [];

  const mockBroker = {
    call: async (method: string) => {
      if (method === "agentDesktop.location") return "C:\\Users\\alice\\AppData\\Local\\Unswitch\\bin\\agent-desktop.exe";
      if (method === "agentDesktop.begin") return desktopScope("observer");
      if (method === "agentDesktop.erase") return undefined;
      return undefined;
    },
    spawnSandboxed: async (profile: { args?: string[] }) => {
      const args = profile.args ?? [];
      if (args[0] === "list-windows") {
        return makeMockChild({ ok: true, command: "list-windows", data: windowsPayload });
      }
      if (args[0] === "snapshot") {
        const winId = args[args.indexOf("--window-id") + 1] ?? "";
        snapshottedWindowIds.push(winId);
        return makeMockChild({
          ok: true,
          command: "snapshot",
          data: {
            app: "notepad.exe",
            bundle_id: "win:notepad",
            window: { id: winId, title: "Notes.txt - Notepad" },
            tree: { role: "document", name: "Transfer quarterly totals to CRM" },
          },
        });
      }
      throw new Error(`Unexpected command ${args.join(" ")}`);
    },
  } as unknown as BrokerClient;

  const priorClient = _setBrokerClientForTest(mockBroker);
  t.after(async () => {
    _setBrokerClientForTest(priorClient);
    await refreshDesktopLocation().catch(() => undefined);
  });

  await refreshDesktopLocation();
  const res = await collectFallbackEpisodeDetailed(DEFAULT_FASTFORWARD_SETTINGS);
  assert.equal(res.failure, undefined);
  assert.deepEqual(snapshottedWindowIds, ["w-notepad"]);
  assert.equal(res.episode.screens.length, 1);
  assert.equal(res.episode.screens[0]?.app, "notepad.exe");
  assert.match(res.episode.screens[0]?.text ?? "", /Transfer quarterly totals to CRM/);

  // When only Unswitch's protected browser tab is open, report `only-protected`.
  windowsPayload = {
    windows: [
      { id: "w-chrome", app: "chrome.exe", bundle_id: "win:chrome", title: SELF_TAB_WINDOW_TITLE, focused: true, self_tab_active: true },
    ],
  };
  const onlyProtected = await collectFallbackEpisodeDetailed(DEFAULT_FASTFORWARD_SETTINGS);
  assert.equal(onlyProtected.failure, "only-protected");
  assert.equal(onlyProtected.episode.screens.length, 0);
});

test("install.ps1 and install.sh pin official agent-desktop v1.4.0 archives with SHA-256 checksums for all 6 targets", () => {
  const ps1 = fs.readFileSync(path.join(process.cwd(), "install.ps1"), "utf8");
  const sh = fs.readFileSync(path.join(process.cwd(), "install.sh"), "utf8");
  const macIcon = fs.readFileSync(path.join(process.cwd(), "packaging", "mac", "install-icon.sh"), "utf8");

  assert.match(ps1, /\$AGENT_DESKTOP_VERSION\s*=\s*'v1\.4\.0'/);
  assert.match(ps1, /d06458d3780ff3e39816940d863e3e81cb3b5150ce35d9da482b36f0f832dcad/);
  assert.match(ps1, /acc9a548e0363799fb23db382f8347b2bc8f7942bbd000cd97942ab724658bb7/);

  assert.match(sh, /PINNED_AGENT_DESKTOP_VERSION="v1\.4\.0"/);
  assert.match(sh, /39f611c44c6e1b3619356bc081f535030b3e096df7e8a39994eb9667417a6fb2/);
  assert.match(sh, /4ebddfbb7f0bb46d6ae08a46f30a02a14943cef0a6bbdefcc5aa9508018c59f6/);
  assert.match(sh, /f602cc8c33374a99bdb03d9af3ebe1abc36b0216d18c6914cb780960139cf6f3/);
  assert.match(sh, /40132c7eb6d9e4393137ba6a6700848c3114966cd75fea45618bbd72e0be898d/);
  assert.match(macIcon, /com\.unswitch\.agent-desktop/);
});

test("checkWinBridgeContract passes on repo and flags narrowed ValidScopeRe or missing ops", () => {
  assert.deepEqual(checkWinBridgeContract(process.cwd()), []);

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "usw-bridge-lint-"));
  try {
    fs.mkdirSync(path.join(tmpRepo, "packaging", "windows", "launcher"), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, "server", "broker"), { recursive: true });
    const loaded = readWindowsLauncherSources(process.cwd())!;
    const realTs = fs.readFileSync(path.join(process.cwd(), "server", "broker", "win-host-bridge.ts"), "utf8");
    fs.writeFileSync(path.join(tmpRepo, "server", "broker", "win-host-bridge.ts"), realTs);
    for (const file of loaded.files) {
      const rel = path.relative(process.cwd(), file);
      let content = fs.readFileSync(file, "utf8");
      if (content.includes('new Regex("^[a-f0-9]{64}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$")')) {
        content = content.replace(
          'new Regex("^[a-f0-9]{64}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$")',
          'new Regex("^[A-Za-z0-9_-]{1,64}$")',
        );
      }
      fs.writeFileSync(path.join(tmpRepo, rel), content);
    }
    const violations = checkWinBridgeContract(tmpRepo);
    assert.ok(violations.some((v) => v.rule === "win-bridge-contract" && /ValidScopeRe/.test(v.message)));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test(
  "compiled Windows Launcher.cs WinHostBridgeHandler executes real desktopScope RPCs with WinHostBridge and DesktopAuthority",
  { timeout: 150_000 },
  async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only compiled Launcher.cs bridge test");
    return;
  }
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const cscPath = [
    path.join(sysRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(sysRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find((p) => fs.existsSync(p));
  if (!cscPath) {
    t.skip(".NET Framework 4 csc.exe not available");
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "usw-cs-bridge-e2e-"));
  const appDataDir = path.join(tmpRoot, "Unswitch");
  const brokerDir = path.join(tmpRoot, "broker");
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(brokerDir, { recursive: true });

  const harnessCsPath = path.join(tmpRoot, "BridgeHarness.cs");
  const harnessExePath = path.join(tmpRoot, "BridgeHarness.exe");
  fs.writeFileSync(
    harnessCsPath,
    `using System;
using System.Reflection;

public static class BridgeHarness
{
    [STAThread]
    public static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--check-recovery")
        {
            WindowsRecoveryChecks.Run();
            return 0;
        }
        if (args.Length < 2) return 2;
        Console.InputEncoding = System.Text.Encoding.UTF8;
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        string secret = args[0];
        string appData = args[1];
        Type handlerType = typeof(UnswitchLauncher.Program).GetNestedType("WinHostBridgeHandler", BindingFlags.NonPublic);
        if (handlerType == null) return 3;
        object outLock = new object();
        Action<string> writeLine = delegate(string line)
        {
            lock (outLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        };
        Action<string> log = delegate(string msg)
        {
            Console.Error.WriteLine(msg);
        };
        using (IDisposable handler = (IDisposable)Activator.CreateInstance(handlerType, new object[] { secret, appData, writeLine, log }))
        {
            MethodInfo handleLine = handlerType.GetMethod("HandleLine", BindingFlags.Public | BindingFlags.Instance);
            FieldInfo prefixField = handlerType.GetField("FramePrefix", BindingFlags.Public | BindingFlags.Static);
            string prefix = (string)prefixField.GetValue(null);
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (!line.StartsWith(prefix, StringComparison.Ordinal)) continue;
                handleLine.Invoke(handler, new object[] { line.Substring(prefix.Length) });
            }
        }
        return 0;
    }
}
`,
  );

  const cscDir = path.dirname(cscPath);
  const uiaClient = path.join(cscDir, "WPF", "UIAutomationClient.dll");
  const uiaTypes = path.join(cscDir, "WPF", "UIAutomationTypes.dll");
  const winBase = path.join(cscDir, "WPF", "WindowsBase.dll");
  const launcherFiles = readWindowsLauncherSources(process.cwd())!.files;
  const cscArgs = [
    "/nologo",
    "/target:exe",
    "/main:BridgeHarness",
    `/out:${harnessExePath}`,
    "/r:System.dll",
    "/r:System.Drawing.dll",
    "/r:System.Security.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.Web.Extensions.dll",
    ...(fs.existsSync(uiaClient) && fs.existsSync(uiaTypes)
      ? [
          `/r:${uiaClient}`,
          `/r:${uiaTypes}`,
          ...(fs.existsSync(winBase) ? [`/r:${winBase}`] : []),
          "/define:HAS_UIA",
        ]
      : []),
    ...launcherFiles,
    path.resolve("tests/WindowsRecoveryChecks.cs"),
    harnessCsPath,
  ];
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(cscPath, cscArgs, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`csc.exe timed out after 120s\n${stdout}\n${stderr}`));
    }, 120_000);
    proc.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`csc.exe spawn error: ${err.message}\n${stdout}\n${stderr}`));
    });
    proc.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`csc.exe exited with code ${code}:\n${stdout}\n${stderr}`));
    });
  });

  await t.test("Windows shows and copies every recovery character before requiring confirmation", () => {
    execFileSync(harnessExePath, ["--check-recovery"], { timeout: 15_000 });
  });

  const secret = "bridge-e2e-secret-key-0123456789";
  const child = spawn(harnessExePath, [secret, appDataDir], { stdio: ["pipe", "pipe", "pipe"] });
  const bridge = new WinHostBridge({ secret, input: child.stdout, output: child.stdin });

  t.after(async () => {
    bridge.close();
    if (!child.killed) child.kill();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("close", () => resolve());
      setTimeout(resolve, 2000);
    });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const slot = "cd".repeat(16);
  const second = "ab".repeat(16);
  const dir = path.join(appDataDir, "storage-keys");
  const file = path.join(dir, slot + ".dpapi");
  await assert.rejects(bridge.storageSlot(slot, false));
  assert.equal(fs.existsSync(dir), false);
  const created = await bridge.storageSlot(slot, true);
  const initial = fs.readFileSync(file);
  assert.equal(initial.includes(created.key.toString("hex")), false);
  assert.deepEqual(await bridge.storageSlot(slot, false), created);
  await assert.rejects(bridge.storageSlot(slot, true));
  assert.deepEqual(fs.readFileSync(file), initial);
  const old = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = tmpRoot;
    const account = "device-" + slot;
    const other = "device-" + second;
    assert.deepEqual(windowsKeyringDriver.loadKey("", account, brokerDir), { status: "ok", key: created.key.toString("hex") });
    assert.equal(windowsKeyringDriver.saveKey("", account, "aa".repeat(32), brokerDir, { overwrite: true }), false);
    assert.equal(windowsKeyringDriver.saveKey("", other, "bb".repeat(32), brokerDir), true);
    assert.equal((await bridge.storageSlot(second, false)).key.toString("hex"), "bb".repeat(32));
    fs.writeFileSync(path.join(dir, second + ".dpapi"), initial);
    await assert.rejects(bridge.storageSlot(second, false));
    assert.deepEqual(fs.readFileSync(file), initial);
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = old;
  }

  const located = await bridge.locateAgentDesktop();
  assert.equal(await bridge.focusUnswitch(), true);

  if (located) {
    const scope = desktopScope("observer");
    assert.equal(scope.length, 101);

    const ver = await bridge.execAgentDesktop({
      args: ["version"],
      scope,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(ver.code, 0, `agent-desktop version stderr: ${ver.stderr}`);
    assert.equal(JSON.parse(ver.stdout).ok, true);

    const status = await bridge.execAgentDesktop({
      args: ["status"],
      scope,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(status.code, 0, `agent-desktop status stderr: ${status.stderr}`);
    const statusJson = JSON.parse(status.stdout) as { ok: boolean; data?: { state_root_privacy?: { ok?: boolean } } };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.data?.state_root_privacy?.ok, true);

    const expectedHashedDir = path.join(
      appDataDir,
      "child-work",
      "ad-" + createHash("sha256").update(scope, "utf8").digest("hex").slice(0, 24),
    );
    assert.equal(fs.existsSync(expectedHashedDir), true, "Expected hashed MAX_PATH-safe scope work directory");

    await assert.rejects(
      () =>
        bridge.execAgentDesktop({
          args: ["version"],
          scope: "short-invalid-scope",
          timeoutMs: 5_000,
          maxBytes: 65536,
        }),
      /Invalid desktop scope/i,
    );
    await assert.rejects(
      () =>
        bridge.execAgentDesktop({
          args: ["version"],
          scope: "../escape",
          timeoutMs: 5_000,
          maxBytes: 65536,
        }),
      /Invalid desktop scope/i,
    );

    const hp = new HostPermissions(
      brokerDir,
      () => {},
      async () => {},
      async () => {},
      (d) => createHash("sha256").update("k:" + d).digest("hex"),
    );
    await hp.setCapabilities(undefined, { prompt: true, typed: false, ghost: false, endpoint: "" }, false);
    const da = new DesktopAuthority(hp, brokerDir, undefined, undefined, undefined, undefined, bridge);
    const ac = new AbortController();
    const obsScope = await da.begin("observer", ac.signal, true);
    const prep = await da.prepare(
      {
        kind: "computer-use",
        binaryPath: located,
        args: ["version"],
        env: {},
        agentDesktopHome: path.join(appDataDir, "child-work", "unused"),
        tmpDir: path.join(appDataDir, "child-work", "unused-tmp"),
        desktopScope: obsScope,
      },
      ac.signal,
    );
    assert.ok(prep.runRemote, "Expected DesktopAuthority.prepare to return runRemote when WinHostBridge is connected");
    const remoteRes = await prep.runRemote(Buffer.alloc(0), ac.signal);
    const filtered = prep.filter ? prep.filter(remoteRes.stdout, remoteRes.code) : remoteRes.stdout;
    prep.finish();
    assert.equal((JSON.parse(filtered) as { ok?: boolean }).ok, true);

    // Exercise compiled C# WinHostBridgeHandler overlay_state, observation_watch, and capture_window RPCs
    const overlayOn = await bridge.setOverlayState({
      active: true,
      style: "observation",
      label: "Observing screen",
      keyText: "Alt+Shift+F",
      hintText: "to finish · Esc cancels",
    });
    assert.equal(typeof overlayOn, "boolean");
    const obsWatchOn = await bridge.setObservationWatch({ active: true, shareTypedContext: false, extraBlocked: [], ownPorts: [8787] });
    assert.equal(typeof obsWatchOn, "boolean");
    const capRes = await bridge.captureWindow({ maxSide: 640, ownPorts: [8787] });
    assert.equal(typeof capRes.ok, "boolean");
    const dimOk = await bridge.setWindowOpacity(0.5);
    assert.equal(typeof dimOk, "boolean");
    const restoreOk = await bridge.setWindowOpacity(1.0);
    assert.equal(restoreOk, true);
    await bridge.setObservationWatch({ active: false });
    await bridge.setOverlayState({ active: false });

    await bridge.killAgentDesktop({ scope });
    assert.equal(fs.existsSync(expectedHashedDir), false, "Expected killAgentDesktop({ scope }) to remove scoped workdir");
  }
});

test("DesktopObservationSession 2-tap lifecycle captures apps while observing, deduplicates, switches on 2nd tap, and cancels cleanly", async () => {
  const { DesktopObservationSession } = await import("../plugins/fastforward/core/desktop-observer.ts");
  const { DEFAULT_FASTFORWARD_SETTINGS } = await import("../plugins/fastforward/settings.ts");

  let fakeTime = 1_000;
  let erasedCount = 0;
  const states: Array<{ observing: boolean; count: number }> = [];

  let phase: "app1" | "self" | "terminal" | "app2" | "final" = "app1";
  let app1Text = "Quarterly Invoice #104 total $420";
  const makeAdResult = (data: Record<string, unknown>) => ({
    ok: true,
    retrySafe: false,
    needsFreshSnapshot: false,
    data,
    rawStdout: JSON.stringify({ ok: true, data }),
  });

  const session = new DesktopObservationSession({
    locateBinary: () => "C:\\Unswitch\\bin\\agent-desktop.exe",
    refreshBinary: async () => undefined,
    beginScope: async () => desktopScope("observer"),
    eraseScope: async () => {
      erasedCount++;
    },
    platform: () => "win32",
    ownPorts: () => [8787],
    now: () => fakeTime,
    pollIntervalMs: 60_000,
    sameWindowRefreshMs: 3_000,
    onStateChange: (observing, count) => states.push({ observing, count }),
    runCommand: async (_bin, args) => {
      if (args[0] === "list-windows") {
        if (phase === "app1") {
          return makeAdResult({
            windows: [{ id: "w-pdf", app: "Acrobat.exe", bundle_id: "win:acrobat", title: "Invoice.pdf", focused: true }],
          });
        }
        if (phase === "self") {
          return makeAdResult({
            windows: [
              { id: "w-chrome", app: "chrome.exe", bundle_id: "win:chrome", title: SELF_TAB_WINDOW_TITLE, focused: true, self_tab_active: true },
              { id: "w-pdf", app: "Acrobat.exe", bundle_id: "win:acrobat", title: "Invoice.pdf", focused: false },
            ],
          });
        }
        if (phase === "terminal") {
          return makeAdResult({
            windows: [{ id: "w-wt", app: "WindowsTerminal.exe", bundle_id: "win:wt", title: "PowerShell", focused: true }],
          });
        }
        return makeAdResult({
          windows: [
            { id: "w-excel", app: "EXCEL.EXE", bundle_id: "win:excel", title: "Budget.xlsx", focused: true },
            { id: "w-pdf", app: "Acrobat.exe", bundle_id: "win:acrobat", title: "Invoice.pdf", focused: false },
          ],
        });
      }
      if (args[0] === "snapshot") {
        const winId = args[args.indexOf("--window-id") + 1];
        if (winId === "w-pdf") {
          return makeAdResult({
            app: "Acrobat.exe",
            bundle_id: "win:acrobat",
            window: { id: "w-pdf", title: "Invoice.pdf" },
            tree: { role: "document", name: app1Text },
          });
        }
        if (winId === "w-excel") {
          const text = phase === "final" ? "Budget cell B2 updated to 420" : "Budget cell B2 is 0";
          return makeAdResult({
            app: "EXCEL.EXE",
            bundle_id: "win:excel",
            window: { id: "w-excel", title: "Budget.xlsx" },
            tree: { role: "document", name: text },
          });
        }
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    },
  });

  // 1st press starts observing without completing
  const started = await session.start(DEFAULT_FASTFORWARD_SETTINGS);
  assert.deepEqual(started, { ok: true });
  assert.equal(session.isObserving, true);

  // Let initial poll settle
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(session.isObserving, true);
  assert.equal(session.bufferedScreens, 1);

  // Repeat poll with same text past sameWindowRefreshMs deduplicates cleanly
  fakeTime += 4_000;
  await session.pollOnce(false);
  assert.equal(session.bufferedScreens, 1);

  // Self Unswitch window & blocked terminal are ignored without dropping or stopping observation
  phase = "self";
  fakeTime += 2_000;
  await session.pollOnce(false);
  assert.equal(session.bufferedScreens, 1);
  assert.equal(session.isObserving, true);

  phase = "terminal";
  fakeTime += 2_000;
  await session.pollOnce(false);
  assert.equal(session.bufferedScreens, 1);

  // Switching to Excel records switchedApp + new screen
  phase = "app2";
  fakeTime += 2_000;
  await session.pollOnce(false);
  assert.equal(session.bufferedScreens, 2);

  // 2nd press takes final capture, erases scope, clears buffers, and returns chronological episode
  phase = "final";
  fakeTime += 2_000;
  const collected = await session.stopAndCollect();
  assert.equal(collected.failure, undefined);
  assert.equal(session.isObserving, false);
  assert.equal(session.bufferedScreens, 0);
  assert.equal(erasedCount, 1);
  assert.equal(collected.episode.screens.length, 3);
  assert.equal(collected.episode.screens[0]?.app, "Acrobat.exe");
  assert.equal(collected.episode.screens[1]?.app, "EXCEL.EXE");
  assert.match(collected.episode.screens[2]?.text ?? "", /updated to 420/);
  assert.equal(collected.episode.events.some((e) => e.kind === "switchedApp" && e.app === "EXCEL.EXE"), true);
  assert.equal(states[0]?.observing, true);
  assert.equal(states.at(-1)?.observing, false);

  // Cancel discards buffers & erases scope cleanly
  phase = "app1";
  app1Text = "Unsent confidential screen";
  await session.start(DEFAULT_FASTFORWARD_SETTINGS);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(session.isObserving, true);
  await session.cancel();
  assert.equal(session.isObserving, false);
  assert.equal(session.bufferedScreens, 0);
  assert.equal(erasedCount, 2);
});

test("Windows/Linux Fast-Forward 2-tap toggle route observes on 1st press, stops on Esc/stop, and drafts review on 2nd press", async (t) => {
  const { Hono } = await import("hono");
  const { mountPluginRoutes, pluginContextFor, registerPlugin } = await import("../server/core/plugins.ts");
  const { registerModelProvider } = await import("../server/core/providers.ts");
  const { COOKIE_NAME } = await import("../server/security/gate.ts");
  const { LOCAL_USER, subscribe, user } = await import("../server/store/db.ts");
  const { fastForwardPlugin } = await import("../plugins/fastforward/server.ts");
  const { setHostCapabilities, updateSettings } = await import("../plugins/fastforward/settings.ts");
  const { refreshDesktopLocation } = await import("../plugins/fastforward/core/agent-desktop-cli.ts");
  const { observerBridge } = await import("../plugins/fastforward/observer-bridge.ts");

  const prevPlatform = process.env.UNSWITCH_HOST_PLATFORM;
  process.env.UNSWITCH_HOST_PLATFORM = "win32";
  const prevState = user(LOCAL_USER).enabledExtensions.fastforward;

  let modelCalls = 0;
  let erased = 0;
  const events: Array<{ event: string; payload?: unknown }> = [];
  const off = subscribe(LOCAL_USER, (evt) => {
    if (evt.type === "plugin.event" && evt.pluginId === "fastforward") {
      events.push({ event: evt.event, payload: evt.payload });
    }
  });

  const makeMockChild = (payload: Record<string, unknown>): BrokerChildHandle => {
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    stdout.once("end", () => emitter.emit("close", 0));
    setTimeout(() => {
      stdout.end(JSON.stringify(payload) + "\n");
      stderr.end();
    }, 0);
    return Object.assign(emitter, { pid: 9001, stdout, stderr, stdin, kill: () => true }) as unknown as BrokerChildHandle;
  };

  const mockBroker = {
    call: async (method: string) => {
      if (method === "agentDesktop.location") return "C:\\Unswitch\\bin\\agent-desktop.exe";
      if (method === "agentDesktop.hostStatus") return { platform: "win32", winBridge: { required: true, connected: true } };
      if (method === "agentDesktop.begin") return desktopScope("observer");
      if (method === "agentDesktop.erase") {
        erased++;
        return undefined;
      }
      if (method === "agentDesktop.setHotkey" || method === "agentDesktop.focusApp") return { ready: true, focused: true };
      return undefined;
    },
    spawnSandboxed: async (profile: { args?: string[] }) => {
      const args = profile.args ?? [];
      if (args[0] === "list-windows") {
        return makeMockChild({
          ok: true,
          command: "list-windows",
          data: { windows: [{ id: "w-doc", app: "notepad.exe", bundle_id: "win:notepad", title: "Spec.txt - Notepad", focused: true }] },
        });
      }
      if (args[0] === "snapshot") {
        return makeMockChild({
          ok: true,
          command: "snapshot",
          data: {
            app: "notepad.exe",
            bundle_id: "win:notepad",
            window: { id: "w-doc", title: "Spec.txt - Notepad" },
            tree: { role: "document", name: "Publish weekly metrics report" },
          },
        });
      }
      return makeMockChild({ ok: true, data: { version: "1.4.0" } });
    },
  } as unknown as BrokerClient;

  const priorClient = _setBrokerClientForTest(mockBroker);
  t.after(async () => {
    off();
    await fastForwardPlugin.onReset?.({ forgetKeys: true });
    setHostCapabilities();
    _setBrokerClientForTest(priorClient);
    await refreshDesktopLocation().catch(() => undefined);
    user(LOCAL_USER).enabledExtensions.fastforward = prevState;
    if (prevPlatform === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
    else process.env.UNSWITCH_HOST_PLATFORM = prevPlatform;
  });

  t.mock.method(observerBridge, "sync", async () => {});
  t.mock.method(observerBridge, "setHandlers", () => {});

  const testModel = { provider: "ff-2tap-test", id: "m1", name: "2-Tap Model" };
  registerModelProvider({
    id: "ff-2tap-test",
    displayName: "2-Tap Test",
    order: 98,
    supportsVision: () => false,
    allModels: () => [testModel],
    modelInfo: () => testModel,
    listInfo: async () => ({ id: "ff-2tap-test", name: "2-Tap", product: "2-Tap", tagline: "", routes: [], models: [testModel], status: "ready" }),
    verify: async () => ({ ok: true }),
    removeKey: async () => {},
    runTurn: async () => ({ failure: null }),
    completeOnce: async () => {
      modelCalls++;
      return JSON.stringify({ task: "Publish the weekly metrics report", confidence: 0.95, data: [] });
    },
  });

  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  user(LOCAL_USER).enabledExtensions.fastforward = true;
  user(LOCAL_USER).settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(ctx, { promptPrepEnabled: true, computerUseEnabled: false, paused: false, inferenceModel: testModel, hotkey: "alt-shift-f" });
  setHostCapabilities({ paused: false, desktop: { enabled: false, readOnly: true, physical: false, blocked: [] }, observer: { prompt: true, typed: false, ghost: false, endpoint: "" } });
  await refreshDesktopLocation();

  const cookie = "b".repeat(64);
  const owner = { draftKey: "ff-2tap-chat", tab: "11111111-1111-4111-8111-111111111111" };
  const post = (route: string, body: Record<string, unknown> = {}) =>
    app.request("/api/plugins/fastforward/" + route, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: COOKIE_NAME + "=" + cookie },
      body: JSON.stringify({ ...owner, ...body }),
    });

  // Tap 1: starts observing, returns immediately with observing: true and zero model calls
  const tap1 = await post("infer", { toggle: true });
  assert.equal(tap1.status, 200);
  assert.deepEqual(await tap1.json(), { ok: true, observing: true, bufferedScreens: 0 });
  assert.equal(modelCalls, 0);

  const st1 = (await (await app.request("/api/plugins/fastforward/status")).json()) as { native: { observing?: boolean } };
  assert.equal(st1.native.observing, true);

  // Stop cancels observation cleanly without triggering prompt generation
  const stopRes = await post("stop-observation");
  assert.equal(stopRes.status, 200);
  assert.equal(modelCalls, 0);
  const stStopped = (await (await app.request("/api/plugins/fastforward/status")).json()) as { native: { observing?: boolean } };
  assert.equal(stStopped.native.observing, false);

  // Tap 1 again, let background capture run, then Tap 2 opens review & drafts prompt
  const tap1Again = await post("infer", { toggle: true });
  assert.equal(tap1Again.status, 200);
  await new Promise((r) => setTimeout(r, 30));

  const reviewPromise = new Promise<{ details?: string; id: string }>((resolve) => {
    const waitRev = subscribe(LOCAL_USER, (evt) => {
      if (evt.type !== "plugin.event" || evt.event !== "review") return;
      waitRev();
      void Promise.resolve(post("review")).then(async (r) => resolve(((await r.json()) as { card: { details?: string; id: string } }).card));
    });
  });

  const tap2Promise = post("infer", { toggle: true });
  const card = await reviewPromise;
  assert.match(card.details ?? "", /Publish weekly metrics report/);
  assert.equal(modelCalls, 0, "Model must wait for review approval before running");

  const decRes = await post("decision", {
    partId: card.id,
    decision: "approve",
    displayedHash: createHash("sha256").update(card.details ?? "").digest("hex"),
  });
  assert.equal(decRes.status, 200);
  const tap2 = await tap2Promise;
  assert.equal(tap2.status, 200);
  assert.equal(modelCalls, 1);
  assert.ok(erased >= 2);
  assert.ok(events.some((e) => e.event === "observation_state"));
});

test("DesktopAuthority prompts once on observation begin and zero times across apps/title changes while preserving security boundaries", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "usw-obs-single-prompt-"));
  const secret = "obs-single-prompt-secret-0123456789";
  const escapeWatches: boolean[] = [];
  let excelTitle = "Budget Q1.xlsx";

  const makeWindows = () => [
    { id: "win_excel", pid: 2001, app: "EXCEL.EXE", title: excelTitle, focused: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } },
    { id: "win_acrobat", pid: 2002, app: "Acrobat.exe", title: "Contract.pdf", focused: false, bounds: { x: 0, y: 0, width: 1000, height: 800 } },
    { id: "win_edge", pid: 2003, app: "msedge.exe", title: "Vendor Portal", focused: false, bounds: { x: 0, y: 0, width: 1280, height: 900 } },
    { id: "win_blocked", pid: 2004, app: "WindowsTerminal.exe", title: "PowerShell", focused: false, bounds: { x: 0, y: 0, width: 900, height: 600 } },
    { id: "win_self", pid: 2003, app: "msedge.exe", title: "Unswitch - Microsoft Edge", focused: false, bounds: { x: 0, y: 0, width: 1280, height: 900 } },
  ];

  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const rawLine = buf.slice(0, nl).replace(/\r$/, "").trim();
        buf = buf.slice(nl + 1);
        if (!rawLine.startsWith(WIN_HOST_PREFIX)) continue;
        const frame = JSON.parse(rawLine.slice(WIN_HOST_PREFIX.length)) as Partial<WinHostRequestFrame>;
        assert.equal(verifyWinHostRequest(secret, frame), true, "Expected valid HMAC on WinHostBridge request");
        const bodyObj = JSON.parse(frame.body!) as Record<string, unknown>;
        let replyBody: Record<string, unknown> = { ok: true };
        if (frame.op === "escape_watch") {
          escapeWatches.push(Boolean(bodyObj.active));
          replyBody = { ready: Boolean(bodyObj.active) };
        } else if (frame.op === "agent_desktop_exec") {
          const adArgs = Array.isArray(bodyObj.args) ? (bodyObj.args as string[]) : [];
          const verb = adArgs[0];
          const okJson = (payload: Record<string, unknown>) => ({
            code: 0,
            timedOut: false,
            stderrB64: "",
            stdoutB64: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
          });
          if (verb === "list-apps") {
            replyBody = okJson({
              ok: true,
              command: "list-apps",
              data: {
                apps: [
                  { pid: 2001, name: "EXCEL.EXE", bundle_id: "EXCEL.EXE" },
                  { pid: 2002, name: "Acrobat.exe", bundle_id: "Acrobat.exe" },
                  { pid: 2003, name: "msedge.exe", bundle_id: "msedge.exe" },
                  { pid: 2004, name: "WindowsTerminal.exe", bundle_id: "WindowsTerminal.exe" },
                ],
              },
            });
          } else if (verb === "list-windows") {
            replyBody = okJson({ ok: true, command: "list-windows", data: { windows: makeWindows() } });
          } else if (verb === "snapshot") {
            const winFlagAt = adArgs.indexOf("--window-id");
            const winId = winFlagAt >= 0 ? adArgs[winFlagAt + 1] : undefined;
            const win = makeWindows().find((w) => w.id === winId) ?? makeWindows()[0];
            replyBody = okJson({
              ok: true,
              command: "snapshot",
              data: {
                app: win.app,
                window: { id: win.id, title: win.title },
                snapshot_id: `snap-${win.id}`,
                tree: { role: "Window", name: win.title, children: [{ role: "Text", name: `Screen text for ${win.title}` }] },
              },
            });
          } else {
            replyBody = {
              code: 1,
              timedOut: false,
              stderrB64: "",
              stdoutB64: Buffer.from(JSON.stringify({ ok: false, error: { code: "FAILED", message: `Unexpected verb ${verb}` } }), "utf8").toString("base64"),
            };
          }
        }
        const replyJson = JSON.stringify(replyBody);
        const replyFrame = {
          type: "reply" as const,
          id: frame.id!,
          ok: true,
          body: replyJson,
          mac: signWinHostReply(secret, frame.id!, true, replyJson),
        };
        socket.write(JSON.stringify(replyFrame) + "\n");
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const clientSocket = net.connect(address.port, "127.0.0.1");
  await new Promise<void>((resolve) => clientSocket.once("connect", resolve));

  const bridge = new WinHostBridge({ secret, input: clientSocket, output: clientSocket });
  t.after(async () => {
    bridge.close("test cleanup");
    clientSocket.destroy();
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const prompts: string[] = [];
  const hp = new HostPermissions(
    tmpRoot,
    () => {},
    async (message) => { prompts.push(message); },
    async () => {},
    (d) => createHash("sha256").update("k:" + d).digest("hex"),
  );
  await hp.setCapabilities(
    { enabled: true, physical: false, readOnly: true, fullControl: false, blocked: [] },
    { prompt: true, typed: false, ghost: false, endpoint: "" },
    false,
  );
  prompts.length = 0;

  const da = new DesktopAuthority(hp, tmpRoot, undefined, undefined, undefined, undefined, bridge);
  const ac = new AbortController();

  const runPrepared = async (scope: string, args: string[]) => {
    const prep = await da.prepare(
      {
        kind: "computer-use",
        binaryPath: "agent-desktop",
        args,
        env: {},
        agentDesktopHome: path.join(tmpRoot, "unused-home"),
        tmpDir: path.join(tmpRoot, "unused-tmp"),
        desktopScope: scope,
      },
      ac.signal,
    );
    try {
      if (prep.immediateResult !== undefined) return JSON.parse(prep.immediateResult) as { ok?: boolean; data?: Record<string, unknown> };
      assert.ok(prep.runRemote, "Expected DesktopAuthority to execute via connected WinHostBridge");
      const remoteRes = await prep.runRemote(Buffer.alloc(0), ac.signal);
      const filtered = prep.filter ? prep.filter(remoteRes.stdout, remoteRes.code) : remoteRes.stdout;
      return JSON.parse(filtered) as { ok?: boolean; data?: Record<string, unknown> };
    } finally {
      prep.finish();
    }
  };

  // 1. Exactly 1 upfront confirmation on observation begin + Esc watch armed.
  const obsScope = await da.begin("observer", ac.signal, true);
  assert.equal(prompts.length, 1, "Observation begin must show exactly 1 upfront confirmation dialog");
  assert.match(prompts[0], /observe open non-blocked windows in memory/i);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(escapeWatches.includes(true), "Expected WinHostBridge Escape watch to arm on observation begin");

  // 2. Listing windows & snapshotting multiple apps and changing titles trigger ZERO extra popups.
  const listed = await runPrepared(obsScope, ["list-windows"]);
  assert.equal(listed.ok, true);
  const snapExcel1 = await runPrepared(obsScope, ["snapshot", "--window-id", "win_excel"]);
  assert.equal(snapExcel1.ok, true);
  excelTitle = "Budget Q2.xlsx";
  const snapExcel2 = await runPrepared(obsScope, ["snapshot", "--window-id", "win_excel"]);
  assert.equal(snapExcel2.ok, true);
  const snapAcrobat = await runPrepared(obsScope, ["snapshot", "--window-id", "win_acrobat"]);
  assert.equal(snapAcrobat.ok, true);
  const snapEdge = await runPrepared(obsScope, ["snapshot", "--window-id", "win_edge"]);
  assert.equal(snapEdge.ok, true);
  assert.equal(prompts.length, 1, "Multi-app and multi-title observation snapshots must trigger zero extra popups");

  // 3. Blocked apps, Unswitch's own window, and operate verbs remain strictly refused.
  await assert.rejects(() => runPrepared(obsScope, ["snapshot", "--window-id", "win_blocked"]), /desktop target or its permission changed/i);
  await assert.rejects(() => runPrepared(obsScope, ["snapshot", "--window-id", "win_self"]), /desktop target or its permission changed/i);
  await assert.rejects(() => runPrepared(obsScope, ["focus-window", "--window-id", "win_excel"]), /desktop target or its permission changed/i);

  // 4. Erasing observation scope disarms Esc watch.
  da.erase(() => true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(escapeWatches.at(-1), false, "Expected WinHostBridge Escape watch to disarm when observation ends");

  // 5. Non-observation read-only Computer Use scope still requires per-target confirmation.
  const roScope = await da.begin("chat_ro", ac.signal, false);
  assert.equal(prompts.length, 2, "Non-observation read-only scope should still prompt on begin");
  const roSnap = await runPrepared(roScope, ["snapshot", "--window-id", "win_excel"]);
  assert.equal(roSnap.ok, true);
  assert.equal(prompts.length, 3, "Non-observation read-only scope must still prompt per target window");
});

test("DesktopObservationSession captures redacted screenshots, click targets, and keyboard/clipboard activity while preserving guardrails", async () => {
  const { DesktopObservationSession, extractSecureBounds, findNodeLabelAtPoint } = await import(
    "../plugins/fastforward/core/desktop-observer.ts"
  );
  const { extractEpisodeKeyframes, formatEpisodePrompt, numberedScreens } = await import("../plugins/fastforward/core/episode.ts");
  const { DEFAULT_FASTFORWARD_SETTINGS } = await import("../plugins/fastforward/settings.ts");

  // Minimal valid JPEG SOI + header bytes accepted by decodeValidJpeg
  const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString(
    "base64",
  );
  let fakeTime = 5_000;
  const watchCalls: Array<{ active: boolean; shareTypedContext?: boolean }> = [];
  const capturedRects: Array<Array<{ x: number; y: number; width: number; height: number }>> = [];
  const uiaTree = {
    role: "Window",
    name: "Billing App",
    bounds: { x: 0, y: 0, width: 1000, height: 700 },
    children: [
      { role: "Password", name: "API Secret", states: ["secure"], bounds: { x: 40, y: 80, width: 220, height: 32 } },
      { role: "Button", name: "Submit Invoice", bounds: { x: 400, y: 300, width: 140, height: 40 } },
    ],
  };

  assert.equal(extractSecureBounds(uiaTree).length, 1);
  assert.equal(findNodeLabelAtPoint(uiaTree, 450, 320), 'Button "Submit Invoice"');
  assert.equal(findNodeLabelAtPoint(uiaTree, 80, 90), null, "Secure password nodes must not expose labels on hit test");

  const session = new DesktopObservationSession({
    locateBinary: () => "agent-desktop.exe",
    refreshBinary: async () => undefined,
    beginScope: async () => desktopScope("observer"),
    eraseScope: async () => undefined,
    platform: () => "win32",
    ownPorts: () => [8787, 5173],
    now: () => fakeTime,
    pollIntervalMs: 5_000,
    sameWindowRefreshMs: 5_000,
    setObservationWatch: async (opts) => {
      watchCalls.push({ active: opts.active, shareTypedContext: opts.shareTypedContext });
      return true;
    },
    captureWindow: async (opts) => {
      capturedRects.push(opts.redactRects ?? []);
      return { ok: true, jpegBase64: sampleJpeg, app: "Billing.exe", window: "Billing App" };
    },
    runCommand: async (_bin, args) => {
      const verb = args[0];
      if (verb === "list-windows") {
        return {
          ok: true,
          retrySafe: false,
          needsFreshSnapshot: false,
          data: { windows: [{ id: "w_bill", pid: 401, app: "Billing.exe", title: "Billing App", focused: true }] },
          rawStdout: "",
        };
      }
      if (verb === "list-apps") {
        return {
          ok: true,
          retrySafe: false,
          needsFreshSnapshot: false,
          data: { apps: [{ pid: 401, name: "Billing.exe", bundle_id: "Billing.exe" }] },
          rawStdout: "",
        };
      }
      return {
        ok: true,
        retrySafe: false,
        needsFreshSnapshot: false,
        data: {
          app: "Billing.exe",
          window: { id: "w_bill", title: "Billing App" },
          tree: uiaTree,
        },
        rawStdout: "",
      };
    },
  });

  await session.start({ ...DEFAULT_FASTFORWARD_SETTINGS, promptPrepEnabled: true, shareTypedContext: true });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(watchCalls[0]?.active, true);
  assert.equal(watchCalls[0]?.shareTypedContext, true);
  assert.equal(capturedRects[0]?.length, 1, "Password box bounds must be forwarded to Windows redactor");

  // Clicking directly inside a secure password box must be dropped completely.
  fakeTime = 5_800;
  session.recordHostActivity({
    kind: "clicked",
    time: 5_800,
    app: "Billing.exe",
    window: "Billing App",
    detail: "left click",
    x: 80,
    y: 90,
    clickX: 0.08,
    clickY: 0.13,
    jpegBase64: sampleJpeg,
  });

  // Record click on Submit Invoice button (while Password box is present, raw click JPEG must NOT be stored unredacted)
  fakeTime = 6_000;
  session.recordHostActivity({
    kind: "clicked",
    time: 6_000,
    app: "Billing.exe",
    window: "Billing App",
    detail: "left click",
    x: 450,
    y: 320,
    clickX: 0.45,
    clickY: 0.46,
    jpegBase64: sampleJpeg,
  });
  // Record click on a clean non-password app (no secure bounds) -> click JPEG keyframe IS kept.
  fakeTime = 6_100;
  session.recordHostActivity({
    kind: "clicked",
    time: 6_100,
    app: "Reports.exe",
    window: "Monthly Report",
    detail: "left click",
    x: 200,
    y: 200,
    clickX: 0.25,
    clickY: 0.35,
    jpegBase64: sampleJpeg,
  });
  session.recordHostActivity({
    kind: "typed",
    time: 6_200,
    app: "Billing.exe",
    window: "Billing App",
    detail: '"INV-2026-99 card 4111-2222-3333-4444"',
  });
  session.recordHostActivity({
    kind: "copied",
    time: 6_400,
    app: "Billing.exe",
    window: "Billing App",
    detail: "Total USD 1490.00",
  });
  // Blocked terminal, blocked bundleId, & Unswitch window must be rejected
  session.recordHostActivity({ kind: "clicked", time: 6_500, app: "WindowsTerminal.exe", window: "PowerShell", detail: "left click" });
  session.recordHostActivity({ kind: "clicked", time: 6_550, app: "Helper.exe", bundleId: "com.1password.1password", window: "Vault", detail: "left click" });
  session.recordHostActivity({ kind: "typed", time: 6_600, app: "msedge.exe", window: "Unswitch - Microsoft Edge", detail: '"secret"' });

  fakeTime = 7_000;
  const collected = await session.stopAndCollect();
  assert.equal(watchCalls.at(-1)?.active, false);
  assert.ok(collected.episode.screens.length >= 2);
  const keyframes = extractEpisodeKeyframes(numberedScreens(collected.episode));
  assert.ok(keyframes.length >= 2, "Expected initial redacted JPEG + clean-window click JPEG keyframes");
  assert.equal(
    keyframes.some((kf) => kf.trigger === "click" && kf.clickX === 0.45 && kf.clickY === 0.46),
    false,
    "Unredacted click JPEG must be dropped when the window contains UIA secure password bounds",
  );
  assert.ok(
    keyframes.some((kf) => kf.trigger === "click" && kf.clickX === 0.25 && kf.clickY === 0.35),
    "Click JPEG on a window with zero secure password bounds should be preserved",
  );

  const formatted = formatEpisodePrompt(collected.episode).prompt;
  assert.match(formatted, /clicked Button "Submit Invoice"/);
  assert.match(formatted, /INV-2026-99/);
  assert.doesNotMatch(formatted, /4111-2222-3333-4444/);
  assert.match(formatted, /copied Total USD 1490\.00/);
  assert.doesNotMatch(formatted, /PowerShell|WindowsTerminal|secret|Vault|API Secret/);
});

test("Windows Computer Use dims Unswitch window opacity to 50% while active and restores to 100% on completion or abort", async (t) => {
  const { Hono } = await import("hono");
  const { mountPluginRoutes, pluginContextFor, registerPlugin } = await import("../server/core/plugins.ts");
  const { LOCAL_USER, user } = await import("../server/store/db.ts");
  const { fastForwardPlugin } = await import("../plugins/fastforward/server.ts");
  const { setHostCapabilities, updateSettings } = await import("../plugins/fastforward/settings.ts");
  const { refreshDesktopLocation } = await import("../plugins/fastforward/core/agent-desktop-cli.ts");
  const { observerBridge } = await import("../plugins/fastforward/observer-bridge.ts");

  const prevPlatform = process.env.UNSWITCH_HOST_PLATFORM;
  process.env.UNSWITCH_HOST_PLATFORM = "win32";
  const prevState = user(LOCAL_USER).enabledExtensions.fastforward;

  const opacityCalls: number[] = [];
  const makeMockChild = (payload: Record<string, unknown>): BrokerChildHandle => {
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    stdout.once("end", () => emitter.emit("close", 0));
    setTimeout(() => {
      stdout.end(JSON.stringify(payload) + "\n");
      stderr.end();
    }, 0);
    return Object.assign(emitter, { pid: 9002, stdout, stderr, stdin, kill: () => true }) as unknown as BrokerChildHandle;
  };

  const mockBroker = {
    call: async (method: string, params?: Record<string, unknown>) => {
      if (method === "agentDesktop.location") return "C:\\Unswitch\\bin\\agent-desktop.exe";
      if (method === "agentDesktop.hostStatus") return { platform: "win32", winBridge: { required: true, connected: true } };
      if (method === "agentDesktop.begin") return desktopScope(typeof params?.chatId === "string" ? params.chatId : "cu");
      if (method === "agentDesktop.setOverlay") return { rendered: true };
      if (method === "agentDesktop.setWindowOpacity") {
        if (typeof params?.opacity === "number") opacityCalls.push(params.opacity);
        return { applied: true };
      }
      if (method === "agentDesktop.setHotkey" || method === "agentDesktop.focusApp") return { ready: true, focused: true };
      return undefined;
    },
    spawnSandboxed: async (profile: { args?: string[] }) => {
      const args = profile.args ?? [];
      if (args[0] === "session" && args[1] === "start") {
        return makeMockChild({ ok: true, command: "session", data: { session_id: "cu-sess-1" } });
      }
      if (args[0] === "cursor-overlay") {
        return makeMockChild({ ok: true, command: "cursor-overlay", data: { rendered: false } });
      }
      if (args[0] === "list-windows") {
        return makeMockChild({
          ok: true,
          command: "list-windows",
          data: { windows: [{ id: "w-1", pid: 501, app: "notepad.exe", bundle_id: "win:notepad", title: "Notes.txt", focused: true }] },
        });
      }
      return makeMockChild({ ok: true, data: {} });
    },
  } as unknown as BrokerClient;

  const priorClient = _setBrokerClientForTest(mockBroker);
  t.after(async () => {
    await fastForwardPlugin.onReset?.({ forgetKeys: true });
    setHostCapabilities();
    _setBrokerClientForTest(priorClient);
    await refreshDesktopLocation().catch(() => undefined);
    user(LOCAL_USER).enabledExtensions.fastforward = prevState;
    if (prevPlatform === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
    else process.env.UNSWITCH_HOST_PLATFORM = prevPlatform;
  });

  t.mock.method(observerBridge, "sync", async () => {});
  t.mock.method(observerBridge, "setHandlers", () => {});

  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  user(LOCAL_USER).enabledExtensions.fastforward = true;
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(ctx, { computerUseEnabled: true, computerUseAccess: "full-control", paused: false });
  setHostCapabilities({
    paused: false,
    desktop: { enabled: true, physical: false, readOnly: false, fullControl: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
  });
  await refreshDesktopLocation();

  const tools = fastForwardPlugin.tools?.(ctx) ?? [];
  const listTool = tools.find((tool) => tool.name === "desktop_list_windows");
  assert.ok(listTool, "Expected desktop_list_windows tool when Computer Use is enabled");

  // 1. Completing Computer Use dims to 0.5 during operation and restores to 1.0 on onRunEnd.
  await listTool.run({}, { userId: LOCAL_USER, chatId: "cu-opacity-1", chatTitle: "CU 1", projectId: null, memoryAllowed: true }, AbortSignal.timeout(5_000));
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(opacityCalls, [0.5]);

  await fastForwardPlugin.onRunEnd?.("cu-opacity-1");
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(opacityCalls, [0.5, 1.0]);

  // 2. Aborting Computer Use dims to 0.5 and restores cleanly to 1.0 via /abort.
  await listTool.run({}, { userId: LOCAL_USER, chatId: "cu-opacity-2", chatTitle: "CU 2", projectId: null, memoryAllowed: true }, AbortSignal.timeout(5_000));
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(opacityCalls, [0.5, 1.0, 0.5]);

  const abortRes = await app.request("/api/plugins/fastforward/abort", { method: "POST" });
  assert.equal(abortRes.status, 200);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(opacityCalls, [0.5, 1.0, 0.5, 1.0]);
});

test("LinuxWindowOpacityController dims verified Unswitch browser windows to 50% and restores on Hyprland (Omarchy), Sway, and X11", async () => {
  // 1. Hyprland (e.g. Omarchy Linux with Chromium --app=http://localhost:8787/)
  const hyprCalls: string[][] = [];
  const hyprClients = [
    { address: "0x55a010", class: "chrome-localhost__-Default", initialClass: "chrome-localhost__-Default", title: "Unswitch" },
    { address: "0x55a020", class: "kitty", initialClass: "kitty", title: "Unswitch — terminal editing code" },
    { address: "0x55a030", class: "google-chrome", initialClass: "google-chrome", title: "GitHub - Pull Requests" },
    { address: "0x55a040;rm", class: "chromium", initialClass: "chromium", title: "Unswitch" },
  ];
  const hypr = new LinuxWindowOpacityController({
    env: () => ({ HYPRLAND_INSTANCE_SIGNATURE: "sig_abc123", XDG_RUNTIME_DIR: "/run/user/1000" }),
    which: (name) => (name === "hyprctl" ? "/usr/bin/hyprctl" : null),
    ownPorts: () => [8787],
    execFile: async (_file, args) => {
      hyprCalls.push([...args]);
      if (args[0] === "-j" && args[1] === "clients") {
        return { stdout: JSON.stringify(hyprClients), stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
  });

  assert.equal(isLinuxBrowserClass("chrome-localhost__-Default"), true);
  assert.equal(isLinuxBrowserClass("kitty"), false);
  assert.equal(await hypr.setOpacity(0.5), true);
  assert.equal(hypr.hasTrackedDimmedWindows, true);
  const dimBatch = hyprCalls.find((c) => c[0] === "--batch")?.[1] ?? "";
  assert.match(dimBatch, /address:0x55a010 alphaoverride 1/);
  assert.match(dimBatch, /address:0x55a010 alphainactiveoverride 1/);
  assert.match(dimBatch, /address:0x55a010 alpha 0\.50/);
  assert.match(dimBatch, /address:0x55a010 alphainactive 0\.50/);
  assert.equal(dimBatch.includes("0x55a020"), false, "Must never dim non-browser terminal windows");
  assert.equal(dimBatch.includes("0x55a030"), false, "Must never dim unrelated browser windows");
  assert.equal(dimBatch.includes("0x55a040"), false, "Must reject malformed non-hex Hyprland addresses");

  // Even if the Unswitch tab title changes before restore, tracked address 0x55a010 must still restore cleanly.
  hyprClients[0]!.title = "Local Chat";
  assert.equal(await hypr.setOpacity(1.0), true);
  assert.equal(hypr.hasTrackedDimmedWindows, false);
  const restoreBatch = hyprCalls.at(-1)?.[1] ?? "";
  assert.match(restoreBatch, /address:0x55a010 alpha 1\.0/);
  assert.match(restoreBatch, /address:0x55a010 alphaoverride 0/);

  // 2. Sway (Wayland)
  const swayCalls: string[][] = [];
  const swayTree = {
    id: 1,
    nodes: [
      { id: 101, app_id: "chromium", name: "Unswitch — http://localhost:8787/" },
      { id: 102, app_id: "Alacritty", name: "Unswitch" },
    ],
    floating_nodes: [
      { id: 202, window_properties: { class: "Google-chrome" }, name: "http://localhost:8787/" },
    ],
  };
  const sway = new LinuxWindowOpacityController({
    env: () => ({ SWAYSOCK: "/run/user/1000/sway-ipc.sock" }),
    which: (name) => (name === "swaymsg" ? "/usr/bin/swaymsg" : null),
    ownPorts: () => [8787],
    execFile: async (_file, args) => {
      swayCalls.push([...args]);
      if (args[0] === "-t" && args[1] === "get_tree") {
        return { stdout: JSON.stringify(swayTree), stderr: "" };
      }
      return { stdout: '[{"success":true}]', stderr: "" };
    },
  });
  assert.equal(await sway.setOpacity(0.5), true);
  assert.ok(swayCalls.some((c) => c[0] === "[con_id=101] opacity 0.50"));
  assert.ok(swayCalls.some((c) => c[0] === "[con_id=202] opacity 0.50"));
  assert.equal(swayCalls.some((c) => c[0]?.includes("102")), false, "Must never dim Alacritty");
  assert.equal(await sway.setOpacity(1.0), true);
  assert.ok(swayCalls.some((c) => c[0] === "[con_id=101] opacity 1"));
  assert.ok(swayCalls.some((c) => c[0] === "[con_id=202] opacity 1"));

  // 3. X11 (_NET_WM_WINDOW_OPACITY via xprop, preserving pre-existing opacity and removing newly added property)
  const x11Calls: string[][] = [];
  const x11 = new LinuxWindowOpacityController({
    env: () => ({ DISPLAY: ":0" }),
    which: (name) => (name === "xprop" ? "/usr/bin/xprop" : null),
    ownPorts: () => [8787],
    execFile: async (_file, args) => {
      x11Calls.push([...args]);
      if (args[0] === "-root") {
        return { stdout: "_NET_CLIENT_LIST(WINDOW): window id # 0x2200001, 0x2200002, 0x2200003\n", stderr: "" };
      }
      if (args[1] === "0x2200001" && args.includes("WM_CLASS")) {
        return {
          stdout: 'WM_CLASS(STRING) = "google-chrome", "Google-chrome"\n_NET_WM_NAME(UTF8_STRING) = "Unswitch"\n_NET_WM_WINDOW_OPACITY:  not found.\n',
          stderr: "",
        };
      }
      if (args[1] === "0x2200002" && args.includes("WM_CLASS")) {
        return {
          stdout: 'WM_CLASS(STRING) = "brave-browser", "Brave-browser"\n_NET_WM_NAME(UTF8_STRING) = "Unswitch"\n_NET_WM_WINDOW_OPACITY(CARDINAL) = 3865470566\n',
          stderr: "",
        };
      }
      if (args[1] === "0x2200003" && args.includes("WM_CLASS")) {
        return {
          stdout: 'WM_CLASS(STRING) = "code", "Code"\n_NET_WM_NAME(UTF8_STRING) = "Unswitch — VS Code"\n',
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(await x11.setOpacity(0.5), true);
  assert.ok(x11Calls.some((c) => c[1] === "0x2200001" && c.includes("-set") && c.includes("2147483648")));
  assert.ok(x11Calls.some((c) => c[1] === "0x2200002" && c.includes("-set") && c.includes("2147483648")));
  assert.equal(x11Calls.some((c) => c[1] === "0x2200003" && c.includes("-set")), false, "Must never dim VS Code");

  assert.equal(await x11.setOpacity(1.0), true);
  assert.ok(x11Calls.some((c) => c[1] === "0x2200001" && c.includes("-remove")), "Must remove opacity property when originally unset");
  assert.ok(x11Calls.some((c) => c[1] === "0x2200002" && c.includes("-set") && c.includes("3865470566")), "Must restore prior custom X11 opacity");

  // 4. Unsupported Wayland compositor (e.g. GNOME Mutter without Hyprland/Sway/X11) fails cleanly to false
  const gnome = new LinuxWindowOpacityController({
    env: () => ({ WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000" }),
    which: () => null,
  });
  assert.equal(await gnome.setOpacity(0.5), false);
});

test("macOS Computer Use minimizes Unswitch window via Accessibility and restores on approval prompt, decline, and run end", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("macOS Accessibility minimize/restore lifecycle test runs on darwin");
    return;
  }
  const { Hono } = await import("hono");
  const { fastForwardPlugin } = await import("../plugins/fastforward/server.ts");
  const { observerBridge } = await import("../plugins/fastforward/observer-bridge.ts");
  const { setHostCapabilities, updateSettings } = await import("../plugins/fastforward/settings.ts");
  const { mountPluginRoutes, pluginContextFor, registerPlugin } = await import("../server/core/plugins.ts");
  const { LOCAL_USER, user } = await import("../server/store/db.ts");

  const minimizeCalls: Array<{ minimized: boolean; bringToFront?: boolean }> = [];
  const prevEnv = {
    UNSWITCH_WIN_BRIDGE_PIPE: process.env.UNSWITCH_WIN_BRIDGE_PIPE,
    WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME,
    WSL_INTEROP: process.env.WSL_INTEROP,
  };
  delete process.env.UNSWITCH_WIN_BRIDGE_PIPE;
  delete process.env.WSL_DISTRO_NAME;
  delete process.env.WSL_INTEROP;

  const fakeBroker = {
    call: async (method: string) => {
      if (method === "agentDesktop.location") return "/usr/bin/agent-desktop";
      if (method === "agentDesktop.begin") return desktopScope("mac-cu-1");
      if (method === "agentDesktop.erase") return undefined;
      if (method === "permissions.capabilities") {
        return {
          paused: false,
          desktop: { enabled: true, physical: false, readOnly: false, fullControl: true, blocked: [] },
          observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
        };
      }
      return {};
    },
    spawnSandboxed: async (req: { args?: string[] }) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      const emitter = new EventEmitter();
      const cmd = req.args?.[0];
      const payload =
        cmd === "session"
          ? { ok: true, data: { session_id: "sess-mac-1" } }
          : cmd === "cursor-overlay"
            ? { ok: true, data: { rendered: false } }
            : cmd === "list-windows"
              ? { ok: true, data: { windows: [{ id: "w-1", app: "Notes", bundle_id: "com.apple.Notes", title: "Draft", focused: true }] } }
              : { ok: true, data: {} };
      setTimeout(() => {
        stdout.end(JSON.stringify(payload));
        stderr.end();
        emitter.emit("close", 0);
      }, 0);
      return Object.assign(emitter, { pid: 9003, stdin, stdout, stderr, kill: () => true }) as unknown as BrokerChildHandle;
    },
  } as unknown as BrokerClient;

  const prevBroker = _setBrokerClientForTest(fakeBroker);
  t.after(async () => {
    await fastForwardPlugin.onRunEnd?.("mac-cu-1");
    setHostCapabilities(undefined);
    _setBrokerClientForTest(prevBroker);
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  t.mock.method(observerBridge, "sync", async () => {});
  t.mock.method(observerBridge, "setHandlers", () => {});
  t.mock.method(observerBridge, "setComputerUseOverlay", async () => true);
  t.mock.method(observerBridge, "setUnswitchWindowMinimized", async (minimized: boolean, opts?: { bringToFront?: boolean }) => {
    minimizeCalls.push({ minimized, ...(opts?.bringToFront ? { bringToFront: true } : {}) });
    return true;
  });

  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  user(LOCAL_USER).enabledExtensions.fastforward = true;
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(ctx, { computerUseEnabled: true, computerUseAccess: "full-control", paused: false });
  setHostCapabilities({
    paused: false,
    desktop: { enabled: true, physical: false, readOnly: false, fullControl: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
  });
  await refreshDesktopLocation();

  const tools = fastForwardPlugin.tools?.(ctx) ?? [];
  const listTool = tools.find((tool) => tool.name === "desktop_list_windows");
  assert.ok(listTool);

  // 1. Starting Computer Use minimizes Unswitch on macOS.
  await listTool.run({}, { userId: LOCAL_USER, chatId: "mac-cu-1", chatTitle: "Mac CU", projectId: null, memoryAllowed: true }, AbortSignal.timeout(5_000));
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(minimizeCalls, [{ minimized: true }]);

  // 2. Approval prompt immediately restores and brings Unswitch to front.
  await fastForwardPlugin.onUserPromptWaiting?.("mac-cu-1", true);
  assert.deepEqual(minimizeCalls, [{ minimized: true }, { minimized: false, bringToFront: true }]);

  // 3. Approving (resuming=true) minimizes Unswitch again while Computer Use continues.
  await fastForwardPlugin.onUserPromptWaiting?.("mac-cu-1", false, true);
  assert.deepEqual(minimizeCalls, [{ minimized: true }, { minimized: false, bringToFront: true }, { minimized: true }]);

  // 4. Another prompt opens -> restores; declining (resuming=false) keeps it visible with no flicker.
  await fastForwardPlugin.onUserPromptWaiting?.("mac-cu-1", true);
  await fastForwardPlugin.onUserPromptWaiting?.("mac-cu-1", false, false);
  assert.deepEqual(minimizeCalls, [
    { minimized: true },
    { minimized: false, bringToFront: true },
    { minimized: true },
    { minimized: false, bringToFront: true },
  ]);

  // 5. Next Computer Use tool start re-minimizes, and onRunEnd restores cleanly.
  await fastForwardPlugin.onToolStart?.("mac-cu-1", listTool.name, listTool);
  await listTool.run({}, { userId: LOCAL_USER, chatId: "mac-cu-1", chatTitle: "Mac CU", projectId: null, memoryAllowed: true }, AbortSignal.timeout(5_000));
  await fastForwardPlugin.onRunEnd?.("mac-cu-1");
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(minimizeCalls.slice(-2), [{ minimized: true }, { minimized: false }]);
});
