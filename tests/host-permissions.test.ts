import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { FolderPinTimeoutError, HostPermissions } from "../server/broker/host-permissions.ts";
import { DesktopAuthority } from "../server/broker/desktop-authority.ts";
import { desktopCommand } from "../server/broker/desktop-command.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";

process.env.NODE_ENV = "test";
const testSignMac = (data: string) => createHmac("sha256", "host-permissions-test-key").update(data).digest("hex");

it("rolls back failed iCloud vault saves without prompting or restoring broader access", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-drive-rollback-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "broker-private");
  const folder = join(root, "Drive");
  mkdirSync(store);
  mkdirSync(folder);
  let prompts = 0;
  const reopen = () => new HostPermissions(store, () => {}, async () => { prompts++; }, async () => {}, testSignMac);
  const host = reopen();
  const fail = () => { throw new Error("Could not save the vault"); };
  await assert.rejects(host.enrollDrive(folder, "write", fail), /save the vault/);
  assert.throws(() => reopen().checkFolders([{ path: folder, mode: "read" }]), /Settings/);
  await host.enrollDrive(folder, "read", confirmed => assert.equal(confirmed, folder));
  await assert.rejects(host.enrollDrive(folder, "write", fail), /save the vault/);
  assert.deepEqual(reopen().readOnlyDrivePaths(), [folder]);
  assert.equal(prompts, 3);
  await host.driveAccess(null);
  await assert.rejects(host.enrollDrive(folder, "write", fail), /save the vault/);
  assert.deepEqual(reopen().inactiveDrivePaths(), [folder]);
  assert.equal(prompts, 4);
});

it("keeps a nested iCloud folder closed and read-only when turning it off or on cannot be saved", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-drive-fence-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "broker-private"), share = join(root, "Share"), drive = join(share, "Drive");
  mkdirSync(store);
  mkdirSync(drive, { recursive: true });
  let locked = false;
  const host = new HostPermissions(store, () => {}, async () => {}, async () => {}, data => locked ? null : testSignMac(data));
  const closed = () => {
    assert.deepEqual([...new Set(host.inactiveDrivePaths())], [drive]);
    assert.deepEqual(host.readOnlyDrivePaths(), [drive]);
    assert.deepEqual(host.checkFolders([{ path: share, mode: "write" }]), [{ path: share, mode: "write" }, { path: drive, mode: "read" }]);
  };
  await host.setFolder(share, "write");
  await host.enrollDrive(drive, "read", () => undefined);
  locked = true;
  await assert.rejects(host.driveAccess(null));
  closed();
  locked = false;
  await host.driveAccess(null);
  assert.deepEqual(host.readOnlyDrivePaths(), []);
  await assert.rejects(host.enrollDrive(drive, "read", () => { throw new Error("Could not save the vault"); }), /save the vault/);
  closed();
});

it("requires fresh host approval, preserves narrower modes and invalidates replaced or revoked folders", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-permissions-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "broker-private"), parent = join(root, "Share"), child = join(parent, "Receipts");
  mkdirSync(store); mkdirSync(child, { recursive: true });
  writeFileSync(join(root, "state.json"), JSON.stringify({ folders: [{path: parent, mode: "write"}], computerUseEnabled: true }));
  const messages: string[] = [];
  let allow = true;
  const confirm = async (text: string) => { messages.push(text); if (!allow) throw new Error("Declined"); };
  const host = new HostPermissions(store, () => {}, confirm, async () => {}, testSignMac);
  const request = [{path: parent, mode: "write" as const}];
  assert.deepEqual(host.folderModes(), []);
  assert.equal(host.desktopEnabled, false);
  assert.throws(() => host.checkFolders(request), /Settings/);
  await host.setFolder(parent, "write");
  await host.setFolder(child, "read");
  assert.deepEqual(host.checkFolders(request), [...request, {path: child, mode: "read"}]);
  assert.throws(() => host.checkFolders([{path: child, mode: "write"}]), /Settings/);
  allow = false;
  await assert.rejects(host.setFolder(child, null), /Declined/);
  assert.equal(new HostPermissions(store, () => {}, confirm, async () => {}, testSignMac).checkFolders(request)[1].mode, "read");
  renameSync(child, join(parent, "Old")); mkdirSync(child);
  assert.throws(() => host.checkFolders(request), /replaced/i);
  allow = true;
  await host.setFolder(parent, null);
  assert.throws(() => host.checkFolders(request), /Settings/);
  assert.ok(messages.length >= 3);
});

it("binds desktop sessions to fresh host enablement and accepts the shipped command shapes", async t => {
  const base = mkdtempSync(join(tmpdir(), "unswitch-desktop-policy-"));
  t.after(() => rmSync(base, {recursive: true, force: true}));
  let approvals = 0;
  const host = new HostPermissions(base, () => {}, async () => { approvals++; }, async () => {}, testSignMac);
  const desktop = new DesktopAuthority(host, base);
  const signal = new AbortController().signal;
  await assert.rejects(desktop.begin("chat-a", signal), /disabled/);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: false, blocked: ["private.app"] });
  const session = await desktop.begin("chat-a", signal);
  const second = await desktop.begin("chat-b", signal);
  assert.notEqual(session, second);
  assert.equal(approvals, 3);
  await host.setCapabilities({ enabled: false });
  await assert.rejects(desktop.begin("chat-c", signal), /disabled/);
  for (const args of [
    ["snapshot", "-i", "--window-id", "42", "--compact", "--timeout-ms", "5000"],
    ["find", "--app", "Preview", "--role", "button"], ["screenshot", "--window-id", "42"],
    ["--wait-timeout", "1000", "wait", "--app", "Preview", "--text", "Opened"],
    ["--headed", "click", "@s1:e1"], ["scroll", "@s1:e1", "--direction", "down", "--amount", "5"],
    ["launch", "--activate", "--", "com.apple.Preview"], ["set-value", "@s1:e2", "--stdin"],
    ["--headed", "mouse-click", "--window-id", "w-42", "--rel-xy", "0.5,0.25", "--modifiers", "cmd", "--modifiers", "shift"],
    ["--headed", "mouse-click", "--ref", "@s1:e1", "--button", "right", "--count", "2", "--modifiers", "cmd"],
    ["--headed", "drag", "--window-id", "w-42", "--from-rel-xy", "0.1,0.2", "--to-rel-xy", "0.8,0.7"],
    ["--headed", "drag", "--window-id", "w-42", "--from", "@s1:e1", "--to", "@s1:e2"],
    ["--headed", "hover", "--window-id", "w-42", "--rel-xy", "0.5,0.5"],
    ["--headed", "hover", "@s1:e1"],
    ["--headed", "triple-click", "@s1:e1"],
    ["--headed", "mouse-wheel", "--window-id", "w-42", "--rel-xy", "0.5,0.5", "--dx", "0", "--dy", "-5"],
  ]) assert.ok(desktopCommand(args).verb);
  for (const args of [["unknown"], ["screenshot"], ["snapshot", "--app", "Terminal"], ["press","cmd+tab","--window-id","42"],
    ["find","--window-id","3","--window-id","4"], ["set-value", "@s1:e1", "unknown"],
    ["--headed", "mouse-click", "--xy", "100,200"],
    ["--headed", "drag", "--from-xy", "10,20", "--to-xy", "30,40"],
    ["--headed", "mouse-wheel", "--x", "100", "--y", "200", "--dy", "-3"],
    ["mouse-click", "--window-id", "w-42", "--rel-xy", "0.5,0.5"],
    ["hover", "@s1:e1"],
    ["triple-click", "@s1:e1"],
    ["--headed", "mouse-click", "--window-id", "w-42", "--rel-xy", "-0.1,0.5"],
    ["--headed", "mouse-click", "--window-id", "w-42", "--rel-xy", "0.5,1.2"],
    ["--headed", "mouse-click", "--window-id", "w-42", "--rel-xy", "NaN,0.5"],
    ["--headed", "mouse-click", "--window-id", "w-42", "--rel-xy", "0.5,0.5", "--modifiers", "super"],
    ["--headed", "mouse-click", "--window-id", "w-42", "--rel-xy", "0.5,0.5", "--modifiers", "cmd", "--modifiers", "cmd"],
    ["--headed", "mouse-wheel", "--window-id", "w-42", "--rel-xy", "0.5,0.5", "--dx", "0", "--dy", "0"],
  ]) assert.throws(() => desktopCommand(args));
});

it("binds desktop reviews and element references to the same conversation, window and current permission", {skip: process.platform !== "darwin"}, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-window-policy-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const prompts: string[] = [];
  const host = new HostPermissions(base, () => {}, async text => { prompts.push(text); }, async () => {}, testSignMac);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: false });
  const win = { id: "42", app: "Preview", bundle_id: "com.apple.Preview", title: "Test document", focused: true, pid: 123 };
  const inventory = async (verb: "list-apps" | "list-windows") => verb === "list-apps"
    ? { apps: [{ name: win.app, bundle_id: win.bundle_id, pid: win.pid }] } : { windows: [win] };
  const authority = new DesktopAuthority(host, base, inventory);
  const signal = new AbortController().signal;
  const first = await authority.begin("first", signal);
  const second = await authority.begin("second", signal);
  function prepare(args: string[], desktopScope = first) {
    return authority.prepare({ kind: "computer-use", binaryPath: "/usr/bin/true", desktopScope,
      agentDesktopHome: join(base, "agent"), tmpDir: join(base, "tmp"), args, env: {} }, signal);
  }
  const listing = await prepare(["list-windows"]);
  try {
    // The Mac helper identifies a window's owner by PID, without a bundle ID.
    const row = { id: win.id, pid: win.pid, app_name: win.app, title: win.title };
    const windows = JSON.parse(listing.filter!(JSON.stringify({ ok: true, data: { windows: [row] } }), 0));
    assert.equal(windows.data.windows[0].bundle_id, win.bundle_id);
    for (const [code, expected] of [["PERM_DENIED", /Accessibility/], ["TIMEOUT", /Timed out/]] as const) {
      const result = JSON.parse(listing.filter!(JSON.stringify({ ok: false, error: { code, message: "private window title" } }), 1));
      assert.equal(result.ok, false);
      assert.match(result.error.message, expected);
      assert.doesNotMatch(result.error.message, /private window title/);
    }
  } finally { listing.finish(); }
  const snapshot = await prepare(["snapshot", "--app", win.app]);
  assert.ok(snapshot.wrapped.args.includes("--window-id"));
  const output = { ok: true, data: { app: win.app, bundle_id: win.bundle_id, window_id: win.id,
    nodes: [{ ref_id: "@s1:e1", role: "button" }, {ref_id: "@s1:e2", role: "textfield", states: ["readonly"]}] } };
  assert.ok(snapshot.filter!(JSON.stringify(output), 0));
  assert.throws(() => snapshot.filter!(JSON.stringify({ok:true, data: {...output.data, window_id: "43"}}), 0));
  snapshot.finish();
  await assert.rejects(prepare(["click", "@s1:e1"], second), /changed/);
  await assert.rejects(prepare(["set-value", "@s1:e2", "--stdin"]), /changed/);
  (await prepare(["click", "@s1:e1"])).finish();
  const count = prompts.length;
  (await prepare(["click", "@s1:e1"])).finish();
  assert.equal(prompts.length, count);
  win.title = "Another document";
  await assert.rejects(prepare(["click", "@s1:e1"]), /changed/);
  await host.setCapabilities({ enabled: true, readOnly: true });
  const readOnly = await authority.begin("read-only", signal);
  await assert.rejects(prepare(["focus-window", "--window-id", win.id], readOnly), /changed/);
  await host.setCapabilities({ enabled: false });
  await assert.rejects(prepare(["snapshot", "--window-id", win.id]), /changed/);
});

it("keeps passive screen and typing permissions independent of Computer Use", async t => {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-observer-permissions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let accept = true, prompts = 0, stops = 0;
  const host = new HostPermissions(dir, () => {}, async () => {
    prompts++;
    if (!accept) throw new Error("Declined");
  }, async () => { stops++; }, testSignMac);
  const denied = { prompt: false, typed: false, ghost: false, endpoint: "" };
  assert.deepEqual(host.observerPolicy, denied);
  await host.setCapabilities(undefined, { ...denied, prompt: true });
  const desktop = new DesktopAuthority(host, dir);
  const signal = new AbortController().signal;
  assert.ok(await desktop.begin("observer", signal, true));
  await assert.rejects(desktop.begin("chat", signal), /disabled/);
  accept = false;
  await assert.rejects(host.setCapabilities({ enabled: true }, { ...denied, prompt: true, typed: true }), /Declined/);
  assert.equal(host.desktopEnabled, false);
  assert.equal(host.observerPolicy.typed, false);
  await host.setCapabilities(undefined, denied);
  await assert.rejects(desktop.begin("observer", signal, true), /disabled/);
  assert.equal(prompts, 3);
  assert.ok(stops >= 2);
});

it("enrolls each feature only from Settings and discards runtime permission flags across the plugin lifecycle", async t => {
  const { duplexPair } = await import("node:stream");
  const { Hono } = await import("hono");
  const { BrokerServer } = await import("../server/broker/service.ts");
  const { BrokerClient, _setBrokerClientForTest } = await import("../server/broker/client.ts");
  const { registerPlugin, pluginContextFor, mountPluginRoutes, setExtensionEnabledAsync } = await import("../server/core/plugins.ts");
  const { fastForwardPlugin } = await import("../plugins/fastforward/server.ts");
  const { currentSettings, setHostCapabilities } = await import("../plugins/fastforward/settings.ts");
  const { observerBridge } = await import("../plugins/fastforward/observer-bridge.ts");
  const { LOCAL_USER, user } = await import("../server/store/db.ts");
  const dir = mkdtempSync(join(tmpdir(), "unswitch-feature-enrollment-"));
  mkdirSync(join(dir, "broker-private"));
  let allow = true;
  const prompts: string[] = [];
  const vault = new EncryptedVaultStore(dir);
  const host = new BrokerServer({ dataDir: dir, vault, confirmHostPermission: async message => {
    prompts.push(message);
    if (!allow) throw new Error("Declined");
  } });
  const [left, right] = duplexPair();
  host.attach(left);
  const client = new BrokerClient(right);
  _setBrokerClientForTest(client);
  t.after(async () => {
    _setBrokerClientForTest(null);
    setHostCapabilities();
    client.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  const stale = { promptPrepEnabled: true, ghostTextEnabled: true, shareTypedContext: true, localLLMEnabled: true,
    paused: true, localLLMURL: "http://127.0.0.1:11434/v1/completions" };
  ctx.setSetting("config", stale);
  user(LOCAL_USER).enabledExtensions.fastforward = false;
  const idle = await (await app.request("/api/plugins/fastforward/status")).json();
  t.mock.method(observerBridge, "sync", async () => {});
  t.mock.method(observerBridge, "permissions", async () => idle.native);
  const change = (patch: object) => app.request("/api/plugins/fastforward/settings", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
  });
  const settings = () => currentSettings(ctx);
  await fastForwardPlugin.onBrokerReady!();
  assert.equal((await change({ promptPrepEnabled: true })).status, 403);
  await setExtensionEnabledAsync(LOCAL_USER, "fastforward", true);
  assert.equal(settings().promptPrepEnabled, false);
  assert.equal(settings().ghostTextEnabled, false);
  assert.equal(settings().paused, false);
  assert.equal((await change({ recorderScreens: 9 })).status, 200);
  assert.equal(Object.hasOwn(ctx.getSetting<object>("config")!, "promptPrepEnabled"), false);
  assert.equal(prompts.length, 0);
  allow = false;
  assert.equal((await change({ promptPrepEnabled: true })).status, 403);
  assert.equal(settings().promptPrepEnabled, false);
  allow = true;
  assert.equal((await change({ promptPrepEnabled: true })).status, 200);
  assert.equal(settings().ghostTextEnabled, false);
  assert.equal(settings().shareTypedContext, false);
  assert.equal((await change({ ghostTextEnabled: true, localLLMEnabled: true, shareTypedContext: true })).status, 200);
  assert.equal(prompts.length, 3);
  assert.equal(settings().computerUseEnabled, false);
  assert.equal((await change({ allowPhysicalInput: true })).status, 403);
  let started!: () => void, release!: () => void;
  const startedCapture = new Promise<void>(resolve => { started = resolve; });
  const releaseCapture = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(observerBridge, "snapshotEpisode", async () => { started(); await releaseCapture; return null; });
  const { COOKIE_NAME } = await import("../server/security/gate.ts");
  const pending = app.request("/api/plugins/fastforward/infer", { method: "POST",
    headers: { "content-type": "application/json", cookie: COOKIE_NAME + "=" + "a".repeat(64) },
    body: JSON.stringify({ draftKey: "fixture-chat", tab: crypto.randomUUID() }),
  });
  await Promise.race([startedCapture, Promise.resolve(pending).then(r => { throw new Error("Capture never started, HTTP " + r.status); })]);
  assert.equal((await change({ paused: true })).status, 200);
  release();
  const interrupted = await pending;
  assert.equal(interrupted.status, 409);
  assert.match(await interrupted.text(), /Desktop settings changed/);
  const persisted = new HostPermissions(join(dir, "broker-private"), () => {}, undefined, undefined, data => vault.hmacForPurpose("host-permissions", data));
  assert.equal(persisted.capabilities.observer.ghost, true);
  assert.equal(persisted.observerPolicy.ghost, false);
  ctx.setSetting("config", {});
  setHostCapabilities();
  await fastForwardPlugin.onBrokerReady!();
  assert.equal(settings().paused, true);
  assert.equal(settings().ghostTextEnabled, true);
  assert.equal(settings().localLLMURL, stale.localLLMURL);
  allow = false;
  assert.equal((await change({ paused: false })).status, 403);
  assert.equal(settings().paused, true);
  allow = true;
  assert.equal((await change({ paused: false })).status, 200);
  assert.equal((await change({ promptPrepEnabled: false })).status, 200);
  assert.equal(settings().shareTypedContext, false);
  assert.equal(settings().ghostTextEnabled, true);
  assert.equal((await change({ ghostTextEnabled: false })).status, 200);
  assert.equal(settings().localLLMEnabled, false);
  assert.equal((await change({ shareTypedContext: true })).status, 403);
  assert.equal((await change({ localLLMEnabled: true })).status, 403);
  assert.equal((await change({ ghostTextEnabled: true })).status, 200);
  await setExtensionEnabledAsync(LOCAL_USER, "fastforward", false);
  ctx.setSetting("config", stale);
  const count = prompts.length;
  await setExtensionEnabledAsync(LOCAL_USER, "fastforward", true);
  assert.equal(settings().ghostTextEnabled, false);
  assert.equal(settings().promptPrepEnabled, false);
  assert.equal(prompts.length, count);
});

it("starts the compiled native observer inside its Mac profile without prompting for system access", {skip: process.platform !== "darwin", timeout: 180_000}, async t => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { observerBinary } = await import("../server/desktop/mac-helper-binary.ts");
  const { wrapObserverCommand } = await import("../server/security/process-sandbox.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-observer-profile-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const code = join(dir, "child-work", "observer-code"), tmp = join(dir, "child-work", "observer-tmp");
  mkdirSync(code, { recursive: true });
  mkdirSync(tmp);
  const binary = await observerBinary.resolve(code);
  assert.ok(binary.path, binary.error ?? "Missing native observer executable");
  const policy = { desktop: false, prompt: false, typed: false, ghost: false, endpoint: "", blocked: [], ownPorts: [] };
  const spec = wrapObserverCommand(binary.path, ["--check-permissions"], {
    PATH: "/usr/bin:/bin", HOME: tmp, TMPDIR: tmp, UNSWITCH_OBSERVER_POLICY: JSON.stringify(policy),
  }, { tmpDir: tmp, dataDir: dir });
  const { stdout } = await promisify(execFile)(spec.command, spec.args, { env: spec.env, cwd: tmp, timeout: 15_000, maxBuffer: 32 * 1024 });
  const dto = JSON.parse(stdout);
  assert.equal(typeof dto.accessibility, "boolean");
  assert.equal(typeof dto.screenRecording, "boolean");

  // Also verify `--inspect-target` decodes the exact ObserverPolicy JSON (including `endpoint: ""`)
  // and exits cleanly under the restricted Seatbelt profile rather than failing policy decode (exit 78).
  const { spawn } = await import("node:child_process");
  const inspectSpec = wrapObserverCommand(binary.path, ["--inspect-target"], {
    PATH: "/usr/bin:/bin", HOME: tmp, TMPDIR: tmp, UNSWITCH_OBSERVER_POLICY: JSON.stringify(policy),
  }, { tmpDir: tmp, dataDir: dir, observerFeatures: { screen: false, typing: false, clipboard: false, desktop: false } });
  const inspectOut = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(inspectSpec.command, inspectSpec.args, { env: inspectSpec.env, cwd: tmp, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout: out }));
    child.stdin.end(JSON.stringify({ pid: process.pid, appName: "SyntheticTestApp" }));
  });
  assert.equal(inspectOut.code, 0, `--inspect-target must exit 0, got ${inspectOut.code} (${inspectOut.stdout})`);
  const inspected = JSON.parse(inspectOut.stdout.trim()) as { ok?: unknown };
  assert.equal(typeof inspected.ok, "boolean");
});

it("H9: changing shared folder grants bumps revision without invalidating observerRevision", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-observer-rev-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "broker-private");
  const shared = join(root, "Shared");
  mkdirSync(store);
  mkdirSync(shared);
  const host = new HostPermissions(store, () => {}, async () => {}, async () => {}, testSignMac);
  const rev0 = host.revision;
  const obs0 = host.observerRevision;
  await host.setFolder(shared, "read");
  assert.equal(host.revision, rev0 + 1, "folder changes must increment revision");
  assert.equal(host.observerRevision, obs0, "folder changes must NOT invalidate observerRevision");
  await host.setCapabilities(undefined, { prompt: true, typed: false, ghost: false, endpoint: "" });
  assert.equal(host.observerRevision, obs0 + 1, "observer capability changes must increment observerRevision");
});

it("retains restrictions and unrelated host grants through failed and retried commits", async t => {
  const dir = mkdtempSync(join(tmpdir(), "host-commit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(realpathSync(dir), "work"), other = join(realpathSync(dir), "other");
  mkdirSync(work); mkdirSync(other);
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, testSignMac);
  await host.setFolder(work, "write");
  await host.setFolder(other, "read");
  await host.setCapabilities({ enabled: true, readOnly: false });
  const file = join(dir, "permissions.json");
  renameSync(file, file + ".saved"); mkdirSync(file);
  try {
    await assert.rejects(host.setFolder(work, "read"));
    assert.throws(() => host.checkFolders([{ path: work, mode: "write" }]));
    assert.equal(host.checkFolders([{ path: other, mode: "read" }]).length, 1);
    await assert.rejects(host.setCapabilities({ readOnly: true, physical: true }));
    assert.equal(host.desktopPolicy.readOnly, true);
    assert.equal(host.desktopPolicy.physical, false);
  } finally { rmSync(file, { recursive: true }); renameSync(file + ".saved", file); }
  await host.setCapabilities({ readOnly: true });
  const reopened = new HostPermissions(dir, () => {}, async () => {}, async () => {}, testSignMac);
  assert.throws(() => reopened.checkFolders([{ path: work, mode: "write" }]));
  assert.equal(reopened.desktopPolicy.readOnly, true);
  assert.equal(reopened.desktopPolicy.physical, false);
});

it("defaults to read-only and requires explicit full control on legacy installations", { skip: process.platform !== "darwin" }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-fc-host-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const prompts: string[] = [];
  const host = new HostPermissions(base, () => {}, async text => { prompts.push(text); }, async () => {}, testSignMac);
  await host.setCapabilities({ enabled: true });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /read approved windows/i);
  assert.equal(host.desktopPolicy.fullControl, false);
  assert.equal(host.desktopPolicy.readOnly, true);

  // Simulate an existing installation's permissions.json written before `fullControl` existed.
  const permFile = join(base, "permissions.json");
  const envelope = JSON.parse(readFileSync(permFile, "utf8")) as {
    version: number;
    machine: string;
    generation: number;
    payload: Record<string, unknown>;
    mac: string;
  };
  delete envelope.payload.fullControl;
  envelope.mac = testSignMac(JSON.stringify({
    version: 1,
    machine: envelope.machine,
    generation: envelope.generation,
    payload: envelope.payload,
  }));
  writeFileSync(permFile, JSON.stringify(envelope), { mode: 0o600 });

  prompts.length = 0;
  const legacyHost = new HostPermissions(base, () => {}, async text => { prompts.push(text); }, async () => {}, testSignMac);
  assert.equal(legacyHost.desktopEnabled, true);
  assert.equal(legacyHost.desktopPolicy.fullControl, false);
  await legacyHost.setCapabilities({ enabled: true, readOnly: false, fullControl: true });
  assert.equal(prompts.length, 1);
  prompts.length = 0;
  assert.equal(legacyHost.desktopPolicy.fullControl, true);
  assert.equal(legacyHost.desktopPolicy.readOnly, false);

  const win = { id: "42", app: "Preview", bundle_id: "com.apple.Preview", title: "Tab 1", focused: true, pid: 123 };
  const inventory = async (verb: "list-apps" | "list-windows") => verb === "list-apps"
    ? { apps: [{ name: win.app, bundle_id: win.bundle_id, pid: win.pid }] } : { windows: [win] };
  const authority = new DesktopAuthority(legacyHost, base, inventory);
  const signal = new AbortController().signal;
  const scope = await authority.begin("fc-legacy-chat", signal);
  const other = await authority.begin("fc-other-chat", signal);

  const prepare = (args: string[], desktopScope = scope) =>
    authority.prepare({
      kind: "computer-use",
      binaryPath: "/usr/bin/true",
      desktopScope,
      agentDesktopHome: join(base, "agent"),
      tmpDir: join(base, "tmp"),
      args,
      env: {},
    }, signal);

  (await prepare(["list-windows"])).finish();
  const snap = await prepare(["snapshot", "--app", win.app]);
  const output = {
    ok: true,
    data: {
      app: win.app,
      bundle_id: win.bundle_id,
      window_id: win.id,
      nodes: [
        { ref_id: "@s1:e1", role: "button", name: "Next tab" },
        { ref_id: "@s1:e2", role: "textfield", name: "Notes" },
        { ref_id: "@s1:e3", role: "textfield", name: "Password", states: ["readonly"] },
      ],
    },
  };
  assert.ok(snap.filter!(JSON.stringify(output), 0));
  snap.finish();

  (await prepare(["click", "@s1:e1"])).finish();
  // Switching tabs changes the window title: stale @s1 refs are rejected for TOCTOU,
  // and a fresh snapshot + set-value on the new tab still produces zero host prompts.
  win.title = "Tab 2";
  await assert.rejects(prepare(["click", "@s1:e1"]), /changed/);
  const snap2 = await prepare(["snapshot", "--app", win.app]);
  const output2 = {
    ok: true,
    data: {
      app: win.app,
      bundle_id: win.bundle_id,
      window_id: win.id,
      nodes: [
        { ref_id: "@s2:e2", role: "textfield", name: "Notes" },
        { ref_id: "@s2:e3", role: "textfield", name: "Password", states: ["readonly"] },
      ],
    },
  };
  assert.ok(snap2.filter!(JSON.stringify(output2), 0));
  snap2.finish();
  (await prepare(["set-value", "@s2:e2", "--stdin"])).finish();
  assert.equal(prompts.length, 0);

  // Cross-chat refs and readonly fields stay rejected even under Full Control.
  await assert.rejects(prepare(["set-value", "@s2:e2", "--stdin"], other), /changed/);
  await assert.rejects(prepare(["set-value", "@s2:e3", "--stdin"]), /changed/);

  // Explicit read-only revokes Full Control immediately.
  await legacyHost.setCapabilities({ enabled: true, readOnly: true });
  assert.equal(legacyHost.desktopPolicy.fullControl, false);
  const ro = await authority.begin("fc-ro-chat", signal);
  assert.equal(prompts.length, 1);
  await assert.rejects(prepare(["click", "@s1:e1"], ro), /changed/);
});

it("translates normalized window-relative coordinates strictly inside live bounds (including negative displays) and enforces physical/focus/bounds checks", { skip: process.platform !== "darwin" }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-coord-translate-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const host = new HostPermissions(base, () => {}, async () => {}, async () => {}, testSignMac);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });
  assert.equal(host.desktopPolicy.physical, true);

  let win: { id: string; app: string; bundle_id: string; title: string; focused: boolean; pid: number; bounds?: { x: number; y: number; width: number; height: number } } = {
    id: "w-excel",
    app: "Microsoft Excel",
    bundle_id: "com.microsoft.Excel",
    title: "Book1.xlsx",
    focused: true,
    pid: 456,
    bounds: { x: -1200, y: 100, width: 1000, height: 800 },
  };
  let secondWin: typeof win = {
    id: "w-other",
    app: "Preview",
    bundle_id: "com.apple.Preview",
    title: "Other.pdf",
    focused: false,
    pid: 457,
    bounds: { x: 100, y: 100, width: 500, height: 500 },
  };
  const inventory = async (verb: "list-apps" | "list-windows") =>
    verb === "list-apps"
      ? { apps: [{ name: win.app, bundle_id: win.bundle_id, pid: win.pid }, { name: secondWin.app, bundle_id: secondWin.bundle_id, pid: secondWin.pid }] }
      : { windows: [win, secondWin] };
  const authority = new DesktopAuthority(host, base, inventory);
  const signal = new AbortController().signal;
  const scope = await authority.begin("coord-chat", signal);
  const prepare = (args: string[]) =>
    authority.prepare({
      kind: "computer-use",
      binaryPath: "/usr/bin/true",
      desktopScope: scope,
      agentDesktopHome: join(base, "agent"),
      tmpDir: join(base, "tmp"),
      args,
      env: {},
    }, signal);

  // Record refs in both windows via snapshot to verify cross-window drag refusal.
  const snap1 = await prepare(["snapshot", "-i", "--compact", "--window-id", "w-excel"]);
  snap1.filter!(JSON.stringify({ ok: true, data: { app: win.app, bundle_id: win.bundle_id, window_id: "w-excel", nodes: [{ ref_id: "@s1:e1", role: "textfield", name: "Name Box" }] } }), 0);
  snap1.finish();
  const snap2 = await prepare(["snapshot", "-i", "--compact", "--window-id", "w-other"]);
  snap2.filter!(JSON.stringify({ ok: true, data: { app: secondWin.app, bundle_id: secondWin.bundle_id, window_id: "w-other", nodes: [{ ref_id: "@s2:e1", role: "button", name: "Next" }] } }), 0);
  snap2.finish();

  // Midpoint & edge clamping inside negative secondary display bounds.
  const midClick = await prepare(["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.5,0.25", "--modifiers", "cmd"]);
  assert.deepEqual(midClick.wrapped.args.slice(-5), ["--headed", "mouse-click", "--xy=-700,300", "--modifiers", "cmd"]);
  midClick.finish();

  const topLeftClick = await prepare(["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0,0"]);
  assert.ok(topLeftClick.wrapped.args.includes("--xy=-1199,101"), `Expected inset top-left, got ${topLeftClick.wrapped.args.join(" ")}`);
  topLeftClick.finish();

  const botRightClick = await prepare(["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "1,1"]);
  assert.ok(botRightClick.wrapped.args.includes("--xy=-201,899"), `Expected inset bottom-right, got ${botRightClick.wrapped.args.join(" ")}`);
  botRightClick.finish();

  const dragPrep = await prepare(["--headed", "drag", "--window-id", "w-excel", "--from-rel-xy", "0.2,0.3", "--to-rel-xy", "0.7,0.8"]);
  assert.ok(dragPrep.wrapped.args.includes("--from-xy=-1000,340"));
  assert.ok(dragPrep.wrapped.args.includes("--to-xy=-500,740"));
  dragPrep.finish();

  const wheelPrep = await prepare(["--headed", "mouse-wheel", "--window-id", "w-excel", "--rel-xy", "0.5,0.5", "--dx", "0", "--dy", "-5"]);
  assert.ok(wheelPrep.wrapped.args.includes("--x=-700"));
  assert.ok(wheelPrep.wrapped.args.includes("--y=500"));
  assert.ok(wheelPrep.wrapped.args.includes("--dy=-5"));
  wheelPrep.finish();

  // Cross-window drag refs must fail closed.
  await assert.rejects(prepare(["--headed", "drag", "--window-id", "w-excel", "--from", "@s1:e1", "--to", "@s2:e1"]));

  // Missing bounds must fail closed.
  const savedBounds = win.bounds;
  win.bounds = undefined;
  await assert.rejects(prepare(["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.5,0.5"]));
  win.bounds = savedBounds;

  // Unfocused window must fail closed.
  win.focused = false;
  await assert.rejects(prepare(["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.5,0.5"]));
  win.focused = true;

  // Unswitch window or blocked window must fail closed.
  win.title = "Unswitch — http://localhost:8787";
  await assert.rejects(prepare(["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.5,0.5"]));
  win.title = "Book1.xlsx";

  // Disabling physical input must refuse coordinate commands (explicit override works).
  await host.setCapabilities({ enabled: true, physical: false });
  assert.equal(host.desktopPolicy.physical, false);
  const scopeNoPhys = await authority.begin("coord-no-phys", signal);
  await assert.rejects(authority.prepare({
    kind: "computer-use",
    binaryPath: "/usr/bin/true",
    desktopScope: scopeNoPhys,
    agentDesktopHome: join(base, "agent"),
    tmpDir: join(base, "tmp"),
    args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.5,0.5"],
    env: {},
  }, signal));
});

it("accepts a renumbered volume only with the same saved UUID and directory ID, including read-only fences", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-volume-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "broker-private"), path = join(root, "My Drive"), fence = join(path, "Private");
  mkdirSync(store);
  mkdirSync(fence, { recursive: true });
  const original = "00000000-0000-4000-8000-000000000001";
  const parent = { dev: "12", ino: "101", volumeUuid: original };
  const child: { dev: string; ino: string; volumeUuid?: string } = { ...parent, ino: "102" };
  let prompts = 0;
  const reopen = () => new HostPermissions(store, () => {}, async () => { prompts++; }, undefined, testSignMac,
    undefined, 0, undefined, { pinFolder: async folder => ({ ...(folder === path ? parent : child) }) });
  const host = reopen();
  const request = [{ path, mode: "write" as const }];
  await host.setFolder(path, "write");
  await host.setFolder(fence, "read", "icloud");
  assert.equal(prompts, 2);

  parent.dev = child.dev = "13";
  const rebooted = reopen();
  assert.deepEqual(await rebooted.checkFoldersAsync(request), [...request, { path: fence, mode: "read" }]);
  await rebooted.allowBrowse(path);
  await rebooted.driveAccess("read");
  await rebooted.setFolder(path, "write");
  assert.equal(prompts, 2);

  child.dev = "12"; // A different volume can reuse the old device number and inode.
  child.volumeUuid = "00000000-0000-4000-8000-000000000002";
  await assert.rejects(rebooted.checkFoldersAsync(request), /disk could not be verified/);
  await assert.rejects(rebooted.driveAccess("read"), /verify the iCloud folder/);
  delete child.volumeUuid;
  await assert.rejects(rebooted.checkFoldersAsync(request), /disk could not be verified/);
  child.volumeUuid = original;
  parent.ino = "103";
  await assert.rejects(rebooted.checkFoldersAsync(request), /replaced/);
  await assert.rejects(rebooted.reconnectFolder(path, "write"), /replaced/);
  assert.equal(prompts, 2);
});

it("never refreshes a legacy pin in the background or accepts a switch during host confirmation", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-legacy-pin-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "Share");
  mkdirSync(path);
  let current: { dev: string; ino: string; volumeUuid?: string } = { dev: "31", ino: "301" };
  const prompts: string[] = [];
  let swap = false;
  const reopen = () => new HostPermissions(root, () => {}, async message => {
    prompts.push(message);
    if (swap) current = { ...current, dev: "33" };
  }, undefined, testSignMac, undefined, 0, undefined, { pinFolder: async () => ({ ...current }) });
  const request = [{ path, mode: "read" as const }];
  await reopen().setFolder(path, "read");
  current = { dev: "32", ino: "301" };
  const host = reopen();
  await assert.rejects(host.checkFoldersAsync(request), /disk could not be verified/);
  await assert.rejects(host.reconnectFolder(path, "read"), /disk could not be verified/);
  current.volumeUuid = "00000000-0000-4000-8000-000000000003";
  await host.restrictSharedFolders(request);
  await assert.rejects(host.checkFoldersAsync(request), /Check access/);
  await assert.rejects(host.reconnectFolder(path, "write"), /authorize access/);
  assert.equal(prompts.length, 1);
  swap = true;
  await assert.rejects(host.reconnectFolder(path, "read"), /selected folder changed/);
  await assert.rejects(reopen().checkFoldersAsync(request), /Check access/);
  swap = false;
  await host.reconnectFolder(path, "read");
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2]?.split("\n\n").at(-1), JSON.stringify(path));
  current.dev = "34";
  assert.deepEqual(await reopen().checkFoldersAsync(request), request);
  await assert.rejects(reopen().checkFoldersAsync([{ path, mode: "write" }]), /Settings/);
});

it("accepts a volume identified during a folder change and refuses every other difference", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-late-volume-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "Share");
  mkdirSync(path);
  type Pin = { dev: string; ino: string; volumeUuid?: string };
  const unidentified: Pin = { dev: "41", ino: "401" };
  const identified: Pin = { ...unidentified, volumeUuid: "00000000-0000-4000-8000-000000000006" };
  const other = "00000000-0000-4000-8000-000000000007";
  let current = unidentified, confirmed = unidentified, prompts = 0;
  const reopen = (store: string) => new HostPermissions(store, () => {}, async () => {
    prompts++;
    current = confirmed;
  }, undefined, testSignMac, undefined, 0, undefined, { pinFolder: async () => ({ ...current }) });
  const request = [{ path, mode: "read" as const }];

  const refused: [string, Pin, Pin][] = [
    ["device changed", unidentified, { ...unidentified, dev: "42" }],
    ["directory changed", unidentified, { ...unidentified, ino: "402" }],
    ["device changed as the volume was identified", unidentified, { ...identified, dev: "42" }],
    ["directory changed as the volume was identified", unidentified, { ...identified, ino: "402" }],
    ["known volume, new device", identified, { ...identified, dev: "42" }],
    ["known volume, new directory", identified, { ...identified, ino: "402" }],
    ["known volume replaced", identified, { ...identified, volumeUuid: other }],
    ["known volume no longer identified", identified, unidentified],
  ];
  for (const [index, [change, before, after]] of refused.entries()) {
    const store = join(root, `refused-${index}`);
    mkdirSync(store);
    current = before;
    confirmed = after;
    const host = reopen(store);
    await assert.rejects(host.setFolder(path, "read"), /selected folder changed/, change);
    assert.deepEqual(host.folderModes(), [], change);
    assert.deepEqual(reopen(store).folderModes(), [], change);
  }

  // An unidentified volume keeps its strict device check.
  const strict = join(root, "strict");
  mkdirSync(strict);
  current = confirmed = unidentified;
  await reopen(strict).setFolder(path, "read");
  assert.deepEqual(await reopen(strict).checkFoldersAsync(request), request);
  current = { ...unidentified, dev: "42" };
  await assert.rejects(reopen(strict).checkFoldersAsync(request), /disk could not be verified/);

  // The volume learned during the change is saved, so it also survives a new device number.
  const learned = join(root, "learned");
  mkdirSync(learned);
  current = unidentified;
  confirmed = identified;
  prompts = 0;
  await reopen(learned).setFolder(path, "read");
  assert.equal(prompts, 1);
  current = { ...identified, dev: "42" };
  assert.deepEqual(await reopen(learned).checkFoldersAsync(request), request);
  current = { ...identified, volumeUuid: other };
  await assert.rejects(reopen(learned).checkFoldersAsync(request), /disk could not be verified/);
  current = unidentified;
  await assert.rejects(reopen(learned).checkFoldersAsync(request), /disk could not be verified/);
});

it("bounds and deduplicates async folder pinning and preserves TOCTOU revision checks", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-async-pin-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "broker-private");
  const stalledDir = join(root, "GoogleDriveObsidian");
  const fastDir = join(root, "FastWorkspace");
  mkdirSync(store, { recursive: true });
  mkdirSync(stalledDir, { recursive: true });
  mkdirSync(fastDir, { recursive: true });

  const realPin = (folder: string) => {
    const resolved = realpathSync.native(folder);
    const st = lstatSync(resolved, { bigint: true });
    return { dev: String(st.dev), ino: String(st.ino) };
  };

  let stallArmed = false;
  let stalledPinCalls = 0;
  const releaseQueue: (() => void)[] = [];
  let stallStarted!: () => void;
  let stallStartedPromise = new Promise<void>((resolve) => { stallStarted = resolve; });

  const pinFolder = async (folder: string) => {
    if (folder === stalledDir && stallArmed) {
      stalledPinCalls++;
      stallStarted();
      await new Promise<void>((resolve) => { releaseQueue.push(resolve); });
    }
    return realPin(folder);
  };

  const host = new HostPermissions(
    store,
    () => {},
    async () => {},
    async () => {},
    testSignMac,
    () => {},
    0,
    undefined,
    { pinFolder, pinTimeoutMs: 120 },
  );

  await host.setFolder(stalledDir, "write");
  await host.setFolder(fastDir, "write");

  // Arm a stall on stalledDir: concurrent checks deduplicate to 1 pin call and time out cleanly,
  // while an independent folder check resolves without waiting.
  stallArmed = true;
  const [res1, res2, fastRes] = await Promise.allSettled([
    host.checkFoldersAsync([{ path: stalledDir, mode: "write" }]),
    host.checkFoldersAsync([{ path: stalledDir, mode: "write" }]),
    host.checkFoldersAsync([{ path: fastDir, mode: "write" }]),
  ]);

  assert.equal(stalledPinCalls, 1);
  assert.equal(fastRes.status, "fulfilled");
  assert.deepEqual(fastRes.value, [{ path: fastDir, mode: "write" }]);
  assert.equal(res1.status, "rejected");
  assert.equal(res2.status, "rejected");
  assert.ok(res1.reason instanceof FolderPinTimeoutError);
  assert.ok(res2.reason instanceof FolderPinTimeoutError);
  assert.match(res1.reason.message, /GoogleDriveObsidian/);

  // Release the underlying OS stall and confirm subsequent checks succeed.
  stallArmed = false;
  for (const resolve of releaseQueue.splice(0)) resolve();
  await new Promise((r) => setTimeout(r, 10));
  const recovered = await host.checkFoldersAsync([{ path: stalledDir, mode: "write" }]);
  assert.deepEqual(recovered, [{ path: stalledDir, mode: "write" }]);

  // TOCTOU check: mutating permissions mid-await fails even once the pin eventually resolves.
  stallArmed = true;
  stallStartedPromise = new Promise<void>((resolve) => { stallStarted = resolve; });
  const pendingCheck = host.checkFoldersAsync([{ path: stalledDir, mode: "write" }]);
  await stallStartedPromise;
  await host.setCapabilities({ enabled: true });
  stallArmed = false;
  for (const resolve of releaseQueue.splice(0)) resolve();
  await assert.rejects(pendingCheck, /host permission change is in progress/i);
});

it("retains host revocation across a failed kernel intersection and restart", async t => {
  const dir = mkdtempSync(join(tmpdir(), "host-revoke-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let locked = false;
  const open = () => new HostPermissions(dir, () => {}, async () => {}, async () => {},
    data => locked ? null : testSignMac(data));
  const host = open();
  await host.setCapabilities({ enabled: true, blocked: ["fixture-old"] });
  locked = true;
  const decode = t.mock.method(TextDecoder.prototype, "decode", () => { throw new Error("fixture kernel failure"); });
  await assert.rejects(host.setCapabilities({ enabled: false, blocked: ["fixture-new"] }), /fixture kernel failure/);
  decode.mock.restore();
  locked = false;
  for (const current of [host, open()]) {
    assert.equal(current.desktopEnabled, false);
    assert.equal(current.desktopPolicy.readOnly, true);
    assert.deepEqual(current.desktopPolicy.blocked, ["fixture-old", "fixture-new"]);
  }
});
