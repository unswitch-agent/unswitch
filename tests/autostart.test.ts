// Start at login: the Linux entry, the broker's rules for changing it, and the real Windows launcher on a throwaway registry key.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { duplexPair, PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setAutostart } from "../server/broker/autostart.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { BrokerServer } from "../server/broker/service.ts";
import { signWinHostReply, WIN_HOST_PREFIX, WinHostBridge, type WinHostRequestFrame } from "../server/broker/win-host-bridge.ts";
import { systemRoutes } from "../server/routes/system.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { linuxAutostart } from "../shared/linux-autostart.mjs";
import type { AutostartStatus } from "../shared/types.ts";
import { compileBridgeHarness, windowsCompiler } from "./helpers/windows-launcher.ts";

function tempDir(t: TestContext): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "usw-autostart-"))).replaceAll("\\", "/");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A Linux home folder with the installed command in place. */
function linuxHome(t: TestContext) {
  const home = tempDir(t);
  fs.mkdirSync(`${home}/.local/bin`, { recursive: true });
  fs.writeFileSync(`${home}/.local/bin/unswitch`, "#!/bin/sh\n", { mode: 0o755 });
  return { home, entry: linuxAutostart({ dataRoot: `${home}/.local/share/unswitch`, env: {}, home }) };
}

/** A bridge to a simulated launcher that answers every signed request. */
function connectLauncher(answer: (op: string, args: Record<string, unknown>) => object): WinHostBridge {
  const secret = "autostart-fixture-secret-0123456789";
  const [input, output] = [new PassThrough(), new PassThrough()];
  createInterface({ input: output }).on("line", (line) => {
    const { id, op, body } = JSON.parse(line.slice(WIN_HOST_PREFIX.length)) as WinHostRequestFrame;
    const reply = JSON.stringify(answer(op, JSON.parse(body) as Record<string, unknown>));
    input.write(`${JSON.stringify({ type: "reply", id, ok: true, body: reply, mac: signWinHostReply(secret, id, true, reply) })}\n`);
  });
  return new WinHostBridge({ secret, input, output });
}

test("the Linux entry starts the installed command in the background and respects the desktop's own off switch", (t) => {
  const { home, entry } = linuxHome(t);
  assert.equal(entry.file, `${home}/.config/autostart/unswitch.desktop`);
  assert.equal(entry.available(), true);
  assert.equal(entry.enabled(), false);
  entry.set(false);

  entry.set(true);
  assert.equal(entry.enabled(), true);
  const text = fs.readFileSync(entry.file, "utf8");
  assert.ok(text.includes(`\nExec="${home}/.local/bin/unswitch" start --background --foreground\n`), text);
  assert.deepEqual(fs.readdirSync(path.dirname(entry.file)), ["unswitch.desktop"]);

  for (const off of ["Hidden=true", "X-GNOME-Autostart-enabled=false", "X-MATE-Autostart-enabled=false"]) {
    fs.writeFileSync(entry.file, `${text}${off}\n`);
    assert.equal(entry.enabled(), false, off);
    entry.set(true);
    assert.equal(entry.enabled(), true, off);
  }
  fs.writeFileSync(entry.file, text.replace("/.local/bin/", "/old/bin/"));
  assert.equal(entry.enabled(), false, "an entry for another command is not this one");

  entry.set(false);
  assert.equal(fs.existsSync(entry.file), false);
  fs.rmSync(`${home}/.local/bin/unswitch`);
  assert.equal(entry.available(), false);
});

test("the Linux entry quotes spaces and percent signs, names a data folder of one's own, and refuses what desktops parse differently", (t) => {
  const home = `${tempDir(t)}/a b%d`;
  const entry = linuxAutostart({ dataRoot: "/data/my unswitch", env: { XDG_CONFIG_HOME: "relative" }, home });
  entry.set(true);
  assert.equal(entry.enabled(), true);
  const exec = fs.readFileSync(entry.file, "utf8").split("\n").find((line) => line.startsWith("Exec="));
  assert.equal(exec, `Exec="/usr/bin/env" "UNSWITCH_DATA_DIR=/data/my unswitch" "${home.replace("%", "%%")}/.local/bin/unswitch" start --background --foreground`);

  const plain = linuxHome(t).home;
  for (const dataRoot of ["/data\nExec=/bin/evil", '/data/"quoted"', "/data/$HOME", "/data/`id`", "/data/back\\slash"]) {
    const refused = linuxAutostart({ dataRoot, env: {}, home: plain });
    assert.equal(refused.available(), false, dataRoot);
    assert.throws(() => refused.set(true), /cannot start at login/);
    assert.equal(fs.existsSync(refused.file), false);
  }
});

test("Linux asks before turning on, never before turning off, and names the terminal command when it cannot ask", async (t) => {
  const { entry } = linuxHome(t);
  let asked = 0;
  let answer: Error | undefined = new Error("Access was not confirmed on this computer.");
  const deps = { launched: true, platform: "linux" as const, linux: entry, confirmAutostart: async () => { asked++; if (answer) throw answer; } };

  await assert.rejects(setAutostart(true, deps), /not confirmed.*unswitch autostart on/);
  assert.equal(fs.existsSync(entry.file), false);
  answer = undefined;
  assert.deepEqual(await setAutostart(true, deps), { available: true, enabled: true });
  assert.deepEqual(await setAutostart(true, deps), { available: true, enabled: true });
  assert.equal(asked, 2, "already on: nothing to ask");
  assert.deepEqual(await setAutostart(false, deps), { available: true, enabled: false });
  assert.equal(asked, 2);

  await assert.rejects(setAutostart("on", deps), /Invalid startup setting/);
  await assert.rejects(setAutostart(true, { ...deps, launched: false }), /installed app/);
  assert.equal(asked, 2);
});

test("Settings reaches the Windows launcher only after a yes on this computer", async (t) => {
  const dataDir = tempDir(t);
  const previous = process.env.UNSWITCH_HOST_PLATFORM;
  process.env.UNSWITCH_HOST_PLATFORM = "win32";
  let enabled = false;
  const sets: Array<Record<string, unknown>> = [];
  const winHostBridge = connectLauncher((op, args) => {
    if (op === "autostart_set") {
      sets.push(args);
      enabled = args.enabled === true;
    }
    return { enabled };
  });
  const prompts: string[] = [];
  let allow = false;
  const broker = new BrokerServer({
    dataDir,
    vault: new EncryptedVaultStore(dataDir, { backendOverride: "file", requireOsKeyring: false }),
    isolation: { engine: "linux-bwrap", state: "enforced", detail: "test" },
    winHostBridge,
    confirmHostPermission: async (message) => {
      prompts.push(message);
      if (!allow) throw new Error("Access was not confirmed on this computer.");
    },
  });
  const [runtime, host] = duplexPair();
  broker.attach(host);
  const client = new BrokerClient(runtime);
  const before = _setBrokerClientForTest(client);
  t.after(async () => {
    _setBrokerClientForTest(before);
    if (previous === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
    else process.env.UNSWITCH_HOST_PLATFORM = previous;
    client.close();
    await broker.stop();
  });
  const post = async (body: object) => {
    const res = await systemRoutes.request("/system/autostart", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as AutostartStatus & { error?: string } };
  };

  assert.deepEqual(await (await systemRoutes.request("/system/autostart")).json(), { available: true, enabled: false });
  const refused = await post({ enabled: true });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error ?? "", /not confirmed on this computer\.$/);
  assert.deepEqual(sets, []);
  allow = true;
  // Nothing else in the request reaches the launcher or the prompt.
  assert.deepEqual(await post({ enabled: true, command: "calc.exe" }), { status: 200, body: { available: true, enabled: true } });
  assert.deepEqual(await post({ enabled: false }), { status: 200, body: { available: true, enabled: false } });
  assert.deepEqual(sets, [{ enabled: true }, { enabled: false }]);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((message) => /^Start .+ each time you log in to this computer\?$/.test(message)), prompts.join());
});

test("the Windows launcher writes, reads and removes its own sign-in entry", { timeout: 120_000 }, async (t) => {
  if (!windowsCompiler()) return t.skip("Needs Windows with the .NET Framework compiler");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-autostart-launcher-"));
  const harness = await compileBridgeHarness(dir);
  const root = `Software\\UnswitchTest-${randomUUID()}`;
  const current = `HKCU\\${root}\\Software\\Microsoft\\Windows\\CurrentVersion`;
  const reg = (...args: string[]) => execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32\\reg.exe"), args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const secret = "autostart-launcher-secret-0123456789";
  const launcher = spawn(harness, [secret, path.join(dir, "Unswitch")], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, HARNESS_REGISTRY: root } });
  const bridge = new WinHostBridge({ secret, input: launcher.stdout, output: launcher.stdin });
  t.after(async () => {
    bridge.close();
    const closed = launcher.exitCode === null ? once(launcher, "close") : undefined;
    launcher.stdin.end();
    const timer = setTimeout(() => launcher.kill(), 4_000);
    await closed;
    clearTimeout(timer);
    reg("delete", `HKCU\\${root}`, "/f");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(await bridge.autostartEnabled(), false);
  await bridge.setAutostart(true);
  assert.equal(await bridge.autostartEnabled(), true);
  assert.ok(reg("query", `${current}\\Run`, "/v", "Unswitch").includes(`"${harness}" --background`));

  // Turned off in Windows Settings or Task Manager, then on again here.
  const approved = `${current}\\Explorer\\StartupApproved\\Run`;
  reg("add", approved, "/v", "Unswitch", "/t", "REG_BINARY", "/d", "030000000000000000000000", "/f");
  assert.equal(await bridge.autostartEnabled(), false);
  await bridge.setAutostart(true);
  assert.equal(await bridge.autostartEnabled(), true);
  reg("add", approved, "/v", "Unswitch", "/t", "REG_BINARY", "/d", "020000000000000000000000", "/f");
  assert.equal(await bridge.autostartEnabled(), true);

  await bridge.setAutostart(false);
  assert.equal(await bridge.autostartEnabled(), false);
  for (const key of [`${current}\\Run`, approved]) assert.throws(() => reg("query", key, "/v", "Unswitch"));
});
