import assert from "node:assert/strict";
import { installNode, NODE_PINS } from "./helpers/pinned-node.mjs";
import { signedCheckout, signManifest } from "./helpers/release-signing.mjs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  buildBrowserLaunchSpec,
  openBrowserWindow,
  readBrowserPreference,
  validateLaunchUrl,
  writeBrowserPreference,
} from "../cli/browser.mjs";
import { sendBody } from "../cli/handover.mjs";
import { buildIcoFromPngs, generateIcoFile } from "../cli/ico.mjs";
import {
  binDir,
  controlSocketPath,
  dataDir,
  installHome,
  launcherPrefsPath,
  logFilePath,
  portFilePath,
} from "../cli/paths.mjs";
import {
  callLauncherCheck,
  hmacSha256Hex,
  runSupervisor,
  sendControlCommand,
  verifyLauncherReplyProof,
} from "../cli/supervisor.mjs";
import {
  MAC_PRIVACY_BUNDLE_IDS,
  MAC_PRIVACY_TCC_SERVICES,
  isSafeRemovalPath,
  macAppPath,
  parseCliArgs,
  removeMacAppIcons,
  resetMacPrivacyPermissions,
  runCli,
  verifyRuntimePidOwner,
} from "../cli/unswitch.mjs";
import {
  assertSafeTarArchive,
  compareSemver,
  parseSha256Sums,
  performUpdate,
  platformReleaseAssets,
  verifyFileSha256,
} from "../cli/updater.mjs";
import { message } from "../shared/messages.ts";
import { assertSafeTarBuffer } from "../shared/tar-safety.mjs";

const REPO_ROOT = process.cwd();

// Minimal server with the same authenticated readiness handshake as the installed broker.
function writeFixtureRuntime(file, { version = "0.3.0", filesReady = true, reportReady = true, exitMs = 0, hasSessions = false, forge = false } = {}) {
  fs.writeFileSync(file, `import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const secret = fs.readFileSync(0, "utf8").trim().split(/\\r?\\n/)[0];
console.log("private-runtime-stdout", secret);
console.error("private-runtime-stderr", secret);
const port = Number(process.env.UNSWITCH_PORT);
const srv = http.createServer((req, res) => {
  const kind = { "/internal/launcher-files": "files", "/internal/launcher-skills": "skills" }[req.url];
  if (req.method !== "POST" || (!kind && req.url !== "/internal/launcher-pair")) { res.writeHead(404); res.end(); return; }
  let body = "";
  req.setEncoding("utf8");
  req.on("data", c => body += c);
  if (kind) {
    req.on("end", () => {
      const sent = JSON.parse(body), sign = text => createHmac("sha256", secret).update(text).digest("hex");
      if (sent.proof !== sign(kind + ":" + sent.nonce + ":" + sent.body)) { res.writeHead(401); res.end(); return; }
      if (kind === "files") {
        // Renamed into place, so that a test never reads half of it.
        const file = path.join(process.env.UNSWITCH_DATA_DIR, "sent.json");
        fs.writeFileSync(file + ".part", sent.body);
        fs.renameSync(file + ".part", file);
      }
      const answer = kind === "files" ? "f".repeat(32) : JSON.stringify([{ id: "skl_0123456789abcdef", name: "Умение" }]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, answer, proof: ${forge} ? "0".repeat(64) : sign(kind + "-ok:" + sent.nonce + ":" + answer) }));
    });
    return;
  }
  req.on("end", () => {
    const { nonce, proof, mint } = JSON.parse(body);
    const prefix = mint === false ? "check" : "pair";
    const expected = createHmac("sha256", secret).update(prefix + ":" + nonce).digest("hex");
    if (proof !== expected) { res.writeHead(401); res.end(JSON.stringify({ ok: false })); return; }
    if (mint === false) {
      const dir = path.join(process.env.UNSWITCH_DATA_DIR, "broker-private");
      const record = { pid: process.pid, port, version: ${JSON.stringify(version)}, filesReady: ${filesReady} };
      if (${reportReady}) fs.writeFileSync(path.join(dir, "runtime-ready.json"), JSON.stringify(record), { mode: 0o600 });
      fs.writeFileSync(path.join(dir, "fixture-cwd"), process.cwd());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, hasSessions: ${hasSessions}, proof: createHmac("sha256", secret).update("ok:" + nonce).digest("hex") }));
      return;
    }
    const token = randomBytes(32).toString("hex");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, token, proof: createHmac("sha256", secret).update("reply:" + nonce + ":" + token).digest("hex") }));
  });
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => setTimeout(() => process.exit(0), ${exitMs})));
`);
}

describe("Cross-OS CLI, browser launcher, updater, and OS icon scripts", () => {
  it("validates local launch URLs strictly and prefers Chromium --app mode with default-browser fallback", () => {
    const token = "a".repeat(64);
    assert.deepEqual(validateLaunchUrl(`http://localhost:8787/#k=${token}`), {
      url: `http://localhost:8787/#k=${token}`,
      origin: "http://localhost:8787",
      port: 8787,
      hasPairingToken: true,
    });
    assert.equal(validateLaunchUrl("http://localhost:8789/").hasPairingToken, false);
    // Files from the file manager come with an ID that works once, next to a pairing token or alone.
    const handed = `f=${"c".repeat(32)}`;
    assert.equal(validateLaunchUrl(`http://localhost:8787/#${handed}`).hasPairingToken, false);
    assert.equal(validateLaunchUrl(`http://localhost:8787/#k=${"a".repeat(64)}&${handed}`).hasPairingToken, true);

    for (const bad of [
      "https://localhost:8787/",
      "http://127.0.0.1:8787/",
      "http://evil.example:8787/",
      "http://localhost:80/",
      "http://localhost:8787/#k=short",
      `http://localhost:8787/#f=${"c".repeat(31)}`,
      `http://localhost:8787/#${handed}&k=${"a".repeat(64)}`,
      `http://localhost:8787/#${handed}&x=1`,
      "http://localhost:8787/;whoami",
    ]) {
      assert.throws(() => validateLaunchUrl(bad), /Invalid Unswitch launch/);
    }

    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    assert.throws(
      () =>
        buildBrowserLaunchSpec(`http://localhost:8787/#k=${token}`, {
          platform: "linux",
          mode: "app",
        }),
      /handoffFileUrl/,
    );
    assert.deepEqual(
      buildBrowserLaunchSpec("http://localhost:8787/", {
        platform: "darwin",
        existsSync: (p) => p === macChrome,
        mode: "app",
      }),
      { command: macChrome, args: ["--app=http://localhost:8787/"], kind: "chromium-app" },
    );
    assert.deepEqual(
      buildBrowserLaunchSpec("http://localhost:8787/", {
        platform: "darwin",
        existsSync: () => false,
        mode: "app",
      }),
      { command: "/usr/bin/open", args: ["http://localhost:8787/"], kind: "default" },
    );

    assert.deepEqual(
      buildBrowserLaunchSpec("http://localhost:8787/", {
        platform: "linux",
        whichSync: () => "/usr/bin/google-chrome",
        mode: "app",
      }),
      { command: "/usr/bin/google-chrome", args: ["--app=http://localhost:8787/", "--class=unswitch"], kind: "chromium-app" },
    );
    assert.deepEqual(
      buildBrowserLaunchSpec("http://localhost:8787/", {
        platform: "linux",
        whichSync: () => "/usr/bin/google-chrome",
        mode: "default",
      }),
      { command: "xdg-open", args: ["http://localhost:8787/"], kind: "default" },
    );

    const winEdge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    assert.deepEqual(
      buildBrowserLaunchSpec("http://localhost:8787/", {
        platform: "win32",
        env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
        existsSync: (p) => p === winEdge,
        mode: "app",
      }),
      { command: winEdge, args: ["--app=http://localhost:8787/"], kind: "chromium-app" },
    );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-prefs-"));
    try {
      const prefs = launcherPrefsPath("linux", { UNSWITCH_HOME: tmp }, tmp);
      assert.equal(readBrowserPreference(prefs, {}), "app");
      writeBrowserPreference(prefs, "default");
      assert.equal(readBrowserPreference(prefs, {}), "default");
      assert.equal(readBrowserPreference(prefs, { UNSWITCH_BROWSER: "app" }), "app");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("separates installHome, binDir, logFilePath, and launcherPrefsPath cleanly across OSes", () => {
    const macInstall = installHome("darwin", {}, "/Users/alex");
    const macData = dataDir("darwin", {}, "/Users/alex");
    assert.equal(macInstall, "/Users/alex/.local/lib/unswitch");
    assert.equal(binDir("darwin", {}, "/Users/alex"), "/Users/alex/.local/bin");
    assert.equal(macData, "/Users/alex/Library/Application Support/Unswitch");
    assert.ok(!launcherPrefsPath("darwin", {}, "/Users/alex").startsWith(macData));

    assert.equal(installHome("linux", {}, "/home/alex"), "/home/alex/.local/lib/unswitch");
    assert.equal(logFilePath("linux", {}, "/home/alex"), "/home/alex/.local/state/unswitch/launcher.log");
    assert.equal(binDir("win32", { LOCALAPPDATA: "C:\\Users\\alex\\AppData\\Local" }, "C:\\Users\\alex"), path.win32.join("C:\\Users\\alex\\AppData\\Local", "Unswitch", "bin"));
  });

  it("generates a valid multi-frame Windows .ico file from public/logo-symbol.png", async (t) => {
    assert.throws(() => buildIcoFromPngs([]), /At least one PNG/);
    assert.throws(() => buildIcoFromPngs([Buffer.from("not-a-png")]), /valid PNG/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-ico-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const out = path.join(dir, "unswitch.ico");
    const res = await generateIcoFile(path.join(REPO_ROOT, "public/logo-symbol.png"), out);
    const raw = fs.readFileSync(out);
    assert.equal(raw.readUInt16LE(0), 0);
    assert.equal(raw.readUInt16LE(2), 1);
    const count = raw.readUInt16LE(4);
    assert.ok(count >= 1 && count === res.frames);
    const firstOffset = raw.readUInt32LE(6 + 12);
    assert.deepEqual(raw.subarray(firstOffset, firstOffset + 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it("parses CLI arguments consistently across subcommands", () => {
    assert.deepEqual(parseCliArgs(["open", "--browser=default"]), { command: "open", subcommand: undefined, args: [], flags: { browser: "default" } });
    assert.deepEqual(parseCliArgs(["start", "--background"]), { command: "start", subcommand: undefined, args: [], flags: { background: true } });
    assert.deepEqual(parseCliArgs(["update", "--check", "--json", "--version", "v0.2.0", "--from-source"]), {
      command: "update",
      subcommand: undefined,
      args: [],
      flags: { check: true, json: true, version: "v0.2.0", "from-source": true },
    });
    assert.deepEqual(parseCliArgs(["uninstall", "--purge-data"]), {
      command: "uninstall",
      subcommand: undefined,
      args: [],
      flags: { "purge-data": true },
    });
    assert.deepEqual(parseCliArgs(["send", "--skill", "skl_0123456789abcdef", "--choose", "--", "-f", "--help", "a.txt"]), {
      command: "send",
      subcommand: "-f",
      args: ["-f", "--help", "a.txt"],
      flags: { skill: "skl_0123456789abcdef", choose: true },
    });
  });

  it("supervises runtime startup via stdin HMAC secret, /internal/launcher-pair, plain reopen, pair, and graceful stop", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-sup-"));
    let sup;
    t.after(async () => {
      await sup?.stop().catch(() => {});
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    });

    // Verify helper signatures match LauncherProof.swift protocol directly.
    const proof = hmacSha256Hex("sec", "ok:nonce1");
    assert.equal(verifyLauncherReplyProof({ secret: "sec", nonce: "nonce1", mint: false, replyProof: proof }), "");
    assert.equal(verifyLauncherReplyProof({ secret: "sec", nonce: "nonce1", mint: false, replyProof: "0".repeat(64) }), null);

    const fixtureScript = path.join(dir, "fixture-boot.mjs");
    writeFixtureRuntime(fixtureScript);

    const openedUrls = [];
    sup = await runSupervisor({
      dataDir: path.join(dir, "data"),
      logFile: path.join(dir, "runtime.log"),
      appRoot: dir,
      bootScript: fixtureScript,
      nodePath: process.execPath,
      port: 19400 + (process.pid % 500),
      installSignalHandlers: false,
      openBrowser: (url) => {
        openedUrls.push(url);
        return { ok: true, kind: "test" };
      },
    });

    assert.equal(openedUrls.length, 1);
    assert.match(openedUrls[0], new RegExp(`^http://localhost:${sup.port}/#k=[a-f0-9]{64}$`));
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "runtime.log"), "utf8"), /private-runtime-|[a-f0-9]{64}/);

    const st = await sendControlCommand(sup.socketPath, { cmd: "status" });
    assert.equal(st.ok, true);
    assert.equal(st.port, sup.port);

    // Reopen must open plain URL (never minting another pairing token automatically).
    const openRes = await sendControlCommand(sup.socketPath, { cmd: "open" });
    assert.equal(openRes.ok, true);
    assert.equal(openedUrls[1], `http://localhost:${sup.port}/`);

    // Explicit pair mints a fresh one-time link on POSIX (0600 Unix socket); refused over un-ACL'd Windows named pipes.
    const pairRes = await sendControlCommand(sup.socketPath, { cmd: "pair", openBrowser: false });
    if (process.platform === "win32") {
      assert.equal(pairRes.ok, false);
      assert.match(pairRes.error ?? "", /named pipe/i);
    } else {
      assert.equal(pairRes.ok, true);
      assert.match(pairRes.url, new RegExp(`^http://localhost:${sup.port}/#k=[a-f0-9]{64}$`));
      assert.notEqual(pairRes.url, openedUrls[0]);
    }

    const stopRes = await sendControlCommand(sup.socketPath, { cmd: "stop" });
    assert.equal(stopRes.ok, true);
    await sup.waitForExit();
    assert.equal(fs.existsSync(sup.socketPath), false);
  });

  /** A supervisor for a fixture runtime in a folder of its own. `children` are the processes it started. */
  function fixtureSupervisor(t, source) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-sup-"));
    const children = [];
    t.after(async () => {
      for (const child of children) if (alive(child.pid)) child.kill("SIGKILL");
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    });
    const bootScript = path.join(dir, "fixture-boot.mjs");
    source(bootScript);
    const dataRoot = path.join(dir, "data");
    const start = (opts = {}) => runSupervisor({
      dataDir: dataRoot, logFile: path.join(dir, "runtime.log"), appRoot: dir, bootScript, nodePath: process.execPath,
      port: 19400 + (process.pid % 500), installSignalHandlers: false, background: true,
      spawnRuntime: (...args) => { const child = spawn(...args); children.push(child); return child; },
      ...opts,
    });
    return { dir, dataRoot, children, start };
  }
  it("hands files to the runtime it started and opens a window for them, with a pairing key only where one is missing", { skip: process.platform === "win32" }, async (t) => {
    const body = sendBody({ args: ["Отчет.txt", "/tmp/-f"], flags: { skill: "skl_0123456789abcdef" } }, "/home/alice");
    assert.deepEqual(JSON.parse(body), { paths: ["/home/alice/Отчет.txt", "/tmp/-f"], skill: "skl_0123456789abcdef" });
    const long = JSON.parse(sendBody({ args: Array.from({ length: 2_000 }, (_, at) => `${"x".repeat(200)}${at}`), flags: { choose: true } }, "/home/alice"));
    assert.ok(long.paths.length > 64);
    assert.equal(long.paths.length + long.more, 2_000);
    assert.equal(long.choose, true);
    assert.deepEqual(JSON.parse(sendBody({ args: [], flags: {}, text: "€".repeat(20_000) })), { paths: [], text: "€".repeat(16_384), cut: true });
    for (const hasSessions of [true, false]) {
      const { dir, dataRoot, start } = fixtureSupervisor(t, file => writeFixtureRuntime(file, { hasSessions }));
      const opened = [], sup = await start({ openBrowser: url => { opened.push(url); } });
      // The files arrive in a new window, long as their names may be together.
      const large = JSON.stringify({ paths: Array.from({ length: 200 }, (_, at) => `/home/alice/${"щ".repeat(100)}${at}`) });
      assert.deepEqual(await sendControlCommand(sup.socketPath, { cmd: "send", body: large }), { ok: true });
      assert.equal(fs.readFileSync(path.join(dataRoot, "sent.json"), "utf8"), large);
      assert.match(opened.join(), new RegExp(`^http://localhost:${sup.port}/#${hasSessions ? "" : "k=[a-f0-9]{64}&"}f=f{32}$`));
      assert.doesNotThrow(() => validateLaunchUrl(opened[0]));
      assert.deepEqual(await sendControlCommand(sup.socketPath, { cmd: "skills" }), { ok: true, skills: [{ id: "skl_0123456789abcdef", name: "Умение" }] });
      // The same from a terminal or a script, with text from another command.
      const command = (...args) => promisify(execFile)(process.execPath, [path.join(REPO_ROOT, "cli/unswitch.mjs"), ...args], { env: { PATH: process.env.PATH, HOME: dir, UNSWITCH_HOME: dir, UNSWITCH_DATA_DIR: dataRoot } });
      assert.equal((await command("skills")).stdout, "skl_0123456789abcdef  Умение\n");
      const sending = command("send", "--text", "--choose");
      sending.child.stdin.end("Обща сума\n");
      await sending;
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataRoot, "sent.json"), "utf8")), { paths: [], text: "Обща сума\n", choose: true });
      const empty = command("send", "--text");
      empty.child.stdin.end(" \n");
      await assert.rejects(empty, /There is no text to send/);
      await assert.rejects(command("send"), /Usage: unswitch send/);
      assert.equal((await sendControlCommand(sup.socketPath, { cmd: "send" })).ok, false);
      await sup.stop();
    }
    const { start } = fixtureSupervisor(t, file => writeFixtureRuntime(file, { forge: true }));
    const opened = [], sup = await start({ openBrowser: url => { opened.push(url); } });
    assert.equal((await sendControlCommand(sup.socketPath, { cmd: "send", body })).ok, false, "an answer without the right proof opens nothing");
    assert.equal((await sendControlCommand(sup.socketPath, { cmd: "skills" })).ok, false);
    assert.deepEqual(opened, []);
    await sup.stop();
  });

  function alive(pid) {
    try { process.kill(pid, 0); return true; }
    catch { return false; }
  }

  it("stop returns only once the runtime is gone, and a stopping runtime leaves the record of a new one", { skip: process.platform === "win32" }, async (t) => {
    const { dir, dataRoot, start } = fixtureSupervisor(t, file => writeFixtureRuntime(file, { exitMs: 700 }));
    const first = await start();
    t.after(() => first.stop());
    const out = await promisify(execFile)(process.execPath, [path.join(REPO_ROOT, "cli/unswitch.mjs"), "stop"], {
      env: { PATH: process.env.PATH, HOME: dir, UNSWITCH_HOME: dir, UNSWITCH_DATA_DIR: dataRoot },
    });
    assert.match(out.stdout, /Unswitch stopped/);
    assert.equal(alive(first.pid), false);
    assert.equal(fs.existsSync(portFilePath(dataRoot)), false);

    const second = await start();
    t.after(() => second.stop());
    fs.writeFileSync(portFilePath(dataRoot), "19999 4242\n");
    await second.stop();
    assert.equal(fs.readFileSync(portFilePath(dataRoot), "utf8"), "19999 4242\n");
  });

  it("a runtime record that goes away while it is read counts as gone", { skip: process.platform === "win32" }, async (t) => {
    const { runtimeRecord } = await import("../cli/activate-install.mjs");
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-record-"));
    t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
    const file = portFilePath(dataRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "19999 4242\n", { mode: 0o600 });
    assert.deepEqual(runtimeRecord(dataRoot), { port: 19999, pid: 4242 });

    const lstat = fs.lstatSync;
    t.mock.method(fs, "lstatSync", (target, options) => {
      const found = lstat(target, options);
      if (target === file) fs.unlinkSync(file);
      return found;
    });
    assert.equal(runtimeRecord(dataRoot), null);
  });

  it("stop without a control socket finds nothing to stop when the runtime record goes away before it is read", { skip: process.platform === "win32" }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-record-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { HOME: dir, UNSWITCH_HOME: dir, UNSWITCH_DATA_DIR: dir };
    const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    t.after(() => {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    Object.assign(process.env, env);
    const file = portFilePath(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "19999 4242\n", { mode: 0o600 });

    // Any check before the read still sees the file.
    const read = fs.readFileSync;
    let beforeRead = () => fs.unlinkSync(file);
    t.mock.method(fs, "readFileSync", (target, ...rest) => {
      if (target === file) beforeRead();
      return read(target, ...rest);
    });
    const log = t.mock.method(console, "log", () => {});
    assert.equal(await runCli(["stop"]), 0);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [["Unswitch is not running."]]);

    // Any other failure to read is still reported.
    fs.writeFileSync(file, "19999 4242\n", { mode: 0o600 });
    beforeRead = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
    await assert.rejects(runCli(["stop"]), { code: "EACCES" });
  });

  it("a start that fails says so and leaves no runtime behind", { skip: process.platform === "win32" }, async (t) => {
    const { dir, dataRoot, children, start } = fixtureSupervisor(t, file => writeFixtureRuntime(file));
    await assert.rejects(start({ socketPath: path.join(dir, "missing", "control.sock") }));
    assert.equal(children.length, 1);
    assert.equal(alive(children[0].pid), false);
    assert.equal(fs.existsSync(portFilePath(dataRoot)), false);

    for (const [code, message] of [[77, /process sandbox.*unswitch doctor/], [78, /Storage locked/], [1, /stopped while it was starting/]]) {
      const failing = fixtureSupervisor(t, file => fs.writeFileSync(file, `process.exit(${code});`));
      await assert.rejects(failing.start(), message);
    }
  });

  it("verifies release checksums, blocks tar traversal, and atomically swaps `current` during update", async (t) => {
    assert.equal(compareSemver("0.1.0", "0.2.0"), -1);
    assert.equal(compareSemver("v1.0.0", "1.0.0"), 0);
    assert.equal(compareSemver("1.2.0", "1.2.0-rc.1"), 1);

    assert.throws(() => parseSha256Sums("badline"), /Malformed SHA256SUMS/);
    assert.deepEqual(platformReleaseAssets("darwin", "arm64"), ["app", "guest-darwin-arm64", "qemu-darwin-arm64", "helpers-darwin-arm64"]);
    assert.deepEqual(platformReleaseAssets("linux", "x64"), ["app", "guest-linux-x64", "helpers-linux-x64"]);
    assert.deepEqual(platformReleaseAssets("win32", "x64"), ["app", "wsl-x64"]);

    // Uninstall path guard rejects root, home, and shared OS directories.
    assert.equal(isSafeRemovalPath("/", { platform: "darwin", home: "/Users/alice" }), false);
    assert.equal(isSafeRemovalPath("/Users/alice", { platform: "darwin", home: "/Users/alice" }), false);
    assert.equal(isSafeRemovalPath("/Applications", { platform: "darwin", home: "/Users/alice" }), false);
    assert.equal(isSafeRemovalPath("/Users/alice/Library/Application Support", { platform: "darwin", home: "/Users/alice" }), false);
    assert.equal(isSafeRemovalPath("/Users/alice/.local/lib", { platform: "darwin", home: "/Users/alice" }), false);
    assert.equal(isSafeRemovalPath("C:\\", { platform: "win32", home: "C:\\Users\\alice", env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" } }), false);
    assert.equal(isSafeRemovalPath("C:\\Users\\alice\\AppData\\Local", { platform: "win32", home: "C:\\Users\\alice", env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" } }), false);
    assert.equal(isSafeRemovalPath("/Users/alice/.local/lib/unswitch", { platform: "darwin", home: "/Users/alice" }), true);
    assert.equal(isSafeRemovalPath("/Users/alice/Library/Application Support/Unswitch", { platform: "darwin", home: "/Users/alice" }), true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-upd-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // Isolate default OS storage roots so a developer's real encrypted profile never leaks into release fixtures.
    const isolatedHome = path.join(dir, "empty-home");
    fs.mkdirSync(isolatedHome, { recursive: true });
    const envKeys = ["HOME", "XDG_DATA_HOME", "LOCALAPPDATA", "APPDATA"];
    const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    for (const k of envKeys) process.env[k] = isolatedHome;
    t.after(() => {
      for (const k of envKeys) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    });

    // Build real fixture release tarballs.
    const pkgSrc = path.join(dir, "pkg-src");
    fs.mkdirSync(pkgSrc, { recursive: true });
    fs.writeFileSync(path.join(pkgSrc, "package.json"), JSON.stringify({ name: "unswitch", version: "0.2.0" }));
    fs.mkdirSync(path.join(pkgSrc, "cli"), { recursive: true });
    fs.writeFileSync(path.join(pkgSrc, "cli/unswitch.mjs"), "// fixture v0.2.0\n");

    fs.mkdirSync(path.join(pkgSrc, "server/guest"), { recursive: true });
    fs.mkdirSync(path.join(pkgSrc, "packaging"));
    // This release pins the Node.js that runs the test, which the installation already has. Nothing downloads one.
    const { node: version } = process.versions;
    const minimums = { [version.split(".")[0]]: version };
    fs.writeFileSync(path.join(pkgSrc, "packaging/toolchain-pins.json"), JSON.stringify({ node: { ...NODE_PINS, version, minimums } }));
    fs.writeFileSync(path.join(pkgSrc, "server/guest/verify-bundle.mjs"), `
      import assert from "node:assert/strict";
      const arg = process.argv[2];
      assert.ok(arg === "--sealed" || arg === "/opt/unswitch/guest");
    `);
    const guestSrc = path.join(dir, "guest-src", "linux-x64");
    fs.mkdirSync(guestSrc, { recursive: true });
    fs.writeFileSync(path.join(guestSrc, "release.json"), JSON.stringify({ version: "0.2.0" }));

    const appTgz = path.join(dir, "unswitch-app-v0.2.0.tar.gz");
    const guestTgz = path.join(dir, "unswitch-guest-linux-x64.tar.gz");
    execFileSync("tar", ["-czf", appTgz, "-C", pkgSrc, "."]);
    execFileSync("tar", ["-czf", guestTgz, "-C", path.join(dir, "guest-src"), "."]);

    const sha = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
    const appSha = sha(appTgz);
    const guestSha = sha(guestTgz);
    assert.equal(verifyFileSha256(appTgz, appSha), appSha);

    const { performUpdate: updateSignedRelease } = await signedCheckout(dir).updater();
    const manifestBytes = JSON.stringify({
      repository: "unswitch-agent/unswitch",
      version: "0.2.0",
      tag: "v0.2.0",
      assets: {
        app: { file: "unswitch-app-v0.2.0.tar.gz", sha256: appSha },
        "guest-linux-x64": { file: "unswitch-guest-linux-x64.tar.gz", sha256: guestSha },
      },
    });
    let corruptMode = false;
    const srv = http.createServer((req, res) => {
      if (req.url === "/release-manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(manifestBytes);
        return;
      }
      if (req.url === "/release-manifest.json.sig") {
        res.end(signManifest(manifestBytes));
        return;
      }
      if (req.url === "/SHA256SUMS.txt") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`${appSha}  unswitch-app-v0.2.0.tar.gz\n${guestSha}  unswitch-guest-linux-x64.tar.gz\n`);
        return;
      }
      if (req.url === "/unswitch-app-v0.2.0.tar.gz") {
        const bytes = fs.readFileSync(appTgz);
        if (corruptMode) bytes[0] ^= 0xff;
        res.writeHead(200);
        res.end(bytes);
        return;
      }
      if (req.url === "/unswitch-guest-linux-x64.tar.gz") {
        res.writeHead(200);
        res.end(fs.readFileSync(guestTgz));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      srv.closeAllConnections?.();
      srv.close();
    });
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const installRoot = path.join(dir, "install");
    const prevDir = path.join(installRoot, "releases", "0.1.0");
    fs.mkdirSync(prevDir, { recursive: true });
    fs.symlinkSync(prevDir, path.join(installRoot, "current"));
    installNode(installRoot, { version });

    // 1. Corrupt download fails closed before modifying `current`.
    corruptMode = true;
    await assert.rejects(
      () => updateSignedRelease({
        installRoot,
        currentVersion: "0.1.0",
        manifestBaseUrl: baseUrl,
        allowLoopbackForTest: true,
        platform: "linux",
        arch: "x64",
        skipNpmInstall: true,
        skipIconRefresh: true,
      }),
      /SHA-256 verification failed/,
    );
    assert.equal(fs.realpathSync(path.join(installRoot, "current")), fs.realpathSync(prevDir));

    // 2. Valid download atomically swaps `current` to 0.2.0 and preserves 0.1.0 for rollback.
    corruptMode = false;
    const out = await updateSignedRelease({
      installRoot,
      currentVersion: "0.1.0",
      manifestBaseUrl: baseUrl,
      allowLoopbackForTest: true,
      platform: "linux",
      arch: "x64",
      skipNpmInstall: true,
      skipIconRefresh: true,
    });
    assert.equal(out.updated, true);
    assert.equal(out.latestVersion, "0.2.0");
    assert.equal(fs.realpathSync(path.join(installRoot, "current")), fs.realpathSync(path.join(installRoot, "releases", "0.2.0")));
    assert.equal(fs.existsSync(prevDir), true);
    assert.equal(fs.existsSync(path.join(installRoot, "current/server/guest/build/linux-x64/release.json")), true);
    // 3. Managed WSL mode skips extracting `guest-linux-*` into user-writable `releases/`.
    const wslInstallRoot = path.join(dir, "wsl-install");
    const wslOut = await updateSignedRelease({
      installRoot: wslInstallRoot,
      currentVersion: "0.1.0",
      manifestBaseUrl: baseUrl,
      allowLoopbackForTest: true,
      platform: "linux",
      arch: "x64",
      managedWsl: true,
      skipNpmInstall: true,
      skipIconRefresh: true,
    });
    assert.equal(wslOut.updated, true);
    assert.equal(fs.existsSync(path.join(wslInstallRoot, "current/server/guest/build/linux-x64/release.json")), false);
  });

  it("validates installer script syntax and creates isolated Linux/macOS app icons cleanly", { timeout: 120_000 }, (t) => {
    execFileSync("sh", ["-n", path.join(REPO_ROOT, "install.sh")]);
    execFileSync("sh", ["-n", path.join(REPO_ROOT, "packaging/windows/unswitch-wsl-start")]);
    execFileSync("bash", ["-n", path.join(REPO_ROOT, "packaging/mac/bundle-lib.sh")]);
    execFileSync("bash", ["-n", path.join(REPO_ROOT, "packaging/mac/install-icon.sh")]);
    execFileSync("bash", ["-n", path.join(REPO_ROOT, "packaging/linux/install-icon.sh")]);
    execFileSync("bash", ["-n", path.join(REPO_ROOT, "packaging/windows/build-wsl-runtime.sh")]);

    // Linux desktop entry & icon creation in temp HOME (including spaces and % escaping)
    const linuxHome = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-lin-icon-"));
    t.after(() => fs.rmSync(linuxHome, { recursive: true, force: true }));
    execFileSync("bash", [path.join(REPO_ROOT, "packaging/linux/install-icon.sh"), path.join(linuxHome, ".local/lib/unswitch"), "/usr/local/bin/unswitch"], {
      env: { ...process.env, HOME: linuxHome, XDG_DATA_HOME: path.join(linuxHome, ".local/share"), UNSWITCH_SKIP_BWRAP_CHECK: "1" },
    });
    const desktop = fs.readFileSync(path.join(linuxHome, ".local/share/applications/unswitch.desktop"), "utf8");
    assert.match(desktop, /Exec="\/usr\/local\/bin\/unswitch" open/);
    assert.match(desktop, /StartupWMClass=unswitch/);
    assert.match(desktop, /Icon=unswitch/);
    assert.match(desktop, /\[Desktop Action skills\]\n(?:Name.*\n)+Exec="\/usr\/local\/bin\/unswitch" send --choose\n/);
    assert.match(desktop, /\[Desktop Action screen\]\n(?:Name.*\n)+Exec="\/usr\/local\/bin\/unswitch" send --screen --choose\n/);

    if (process.platform === "darwin") {
      // macOS non-swiftc shell fallback check + plutil + Info.plist + install-root.txt
      const macHome = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-mac-icon-"));
      t.after(() => fs.rmSync(macHome, { recursive: true, force: true }));
      const instRoot = path.join(macHome, "install");
      const appDest = path.join(macHome, "Applications/Unswitch.app");
      fs.mkdirSync(instRoot, { recursive: true });
      execFileSync("bash", [path.join(REPO_ROOT, "packaging/mac/install-icon.sh"), instRoot, appDest], {
        env: { ...process.env, HOME: macHome, UNSWITCH_SKIP_SWIFTC: "1", UNSWITCH_BIN_PATH: "/tmp/unswitch-cli" },
      });
      assert.equal(fs.existsSync(path.join(appDest, "Contents/MacOS/Unswitch")), true);
      assert.equal(fs.existsSync(path.join(appDest, "Contents/Resources/install-root.txt")), true);
      assert.equal(fs.readFileSync(path.join(appDest, "Contents/Resources/install-root.txt"), "utf8").split("\n")[0], instRoot);
      assert.match(fs.readFileSync(path.join(appDest, "Contents/MacOS/Unswitch"), "utf8"), /exec '\/tmp\/unswitch-cli' open/);

      // Auto-destination prefers writable UNSWITCH_SYSTEM_APPS_DIR (/Applications) and cleans stale ~/Applications CLI bundle
      const sysAppsWritable = path.join(macHome, "SysAppsWritable");
      fs.mkdirSync(sysAppsWritable, { recursive: true });
      execFileSync("bash", [path.join(REPO_ROOT, "packaging/mac/install-icon.sh"), instRoot], {
        env: { ...process.env, HOME: macHome, UNSWITCH_SYSTEM_APPS_DIR: sysAppsWritable, UNSWITCH_SKIP_SWIFTC: "1", UNSWITCH_BIN_PATH: "/tmp/unswitch-cli" },
      });
      assert.equal(fs.existsSync(path.join(sysAppsWritable, "Unswitch.app/Contents/MacOS/Unswitch")), true);
      assert.equal(fs.existsSync(appDest), false, "stale CLI-managed ~/Applications/Unswitch.app should be cleaned up when /Applications succeeds");
      assert.equal(macAppPath(macHome, sysAppsWritable), path.join(sysAppsWritable, "Unswitch.app"));

      // Read-only system Applications directory falls back cleanly to ~/Applications/Unswitch.app
      const sysAppsReadOnly = path.join(macHome, "SysAppsReadOnly");
      fs.mkdirSync(sysAppsReadOnly, { recursive: true });
      fs.chmodSync(sysAppsReadOnly, 0o555);
      t.after(() => {
        try { fs.chmodSync(sysAppsReadOnly, 0o755); } catch {}
      });
      execFileSync("bash", [path.join(REPO_ROOT, "packaging/mac/install-icon.sh"), instRoot], {
        env: { ...process.env, HOME: macHome, UNSWITCH_SYSTEM_APPS_DIR: sysAppsReadOnly, UNSWITCH_SKIP_SWIFTC: "1", UNSWITCH_BIN_PATH: "/tmp/unswitch-cli" },
      });
      assert.equal(fs.existsSync(path.join(appDest, "Contents/MacOS/Unswitch")), true);
      assert.equal(macAppPath(macHome, sysAppsReadOnly), appDest);
      const plist = fs.readFileSync(path.join(appDest, "Contents/Info.plist"), "utf8");
      assert.equal(plist.includes("LSUIElement"), false, "Info.plist must not hide Unswitch from the macOS Dock");
      assert.match(plist, /NSInputMonitoringUsageDescription/);
      assert.match(plist, /NSAccessibilityUsageDescription/);
      assert.match(plist, /NSScreenCaptureUsageDescription/);
      assert.match(plist, /NSAppleEventsUsageDescription/);

      // removeMacAppIcons removes both system and home copies cleanly
      const removedRes = removeMacAppIcons({ home: macHome, systemAppsDir: sysAppsWritable });
      assert.equal(removedRes.notRemoved.length, 0);
      assert.equal(fs.existsSync(path.join(sysAppsWritable, "Unswitch.app")), false);
      assert.equal(fs.existsSync(appDest), false);

      // Compile real Launcher.swift + LauncherProof.swift with current macOS SDK to guarantee zero build regressions.
      const compiledBin = path.join(macHome, "UnswitchCompiled");
      const moduleCache = path.join(macHome, "module-cache");
      fs.mkdirSync(moduleCache, { recursive: true });
      const target = process.arch === "arm64" ? "arm64-apple-macos14.0" : "x86_64-apple-macos14.0";
      execFileSync(
        "swiftc",
        ["-O", "-target", target, "-module-cache-path", moduleCache, "-o", compiledBin, path.join(REPO_ROOT, "packaging/mac/Launcher.swift"), path.join(REPO_ROOT, "packaging/mac/LauncherProof.swift"), "-framework", "AppKit", "-framework", "ApplicationServices"],
        { stdio: "pipe" },
      );
      assert.equal(fs.existsSync(compiledBin), true);

      // Compile and run LauncherProofChecks.swift against LauncherProof.swift.
      const proofBin = path.join(macHome, "LauncherProofChecks");
      execFileSync(
        "swiftc",
        ["-O", "-target", target, "-module-cache-path", moduleCache, "-o", proofBin, path.join(REPO_ROOT, "tests/LauncherProofChecks.swift"), path.join(REPO_ROOT, "packaging/mac/LauncherProof.swift")],
        { stdio: "pipe" },
      );
      execFileSync(proofBin, [], { stdio: "pipe" });
    }

    const buildSh = fs.readFileSync(path.join(REPO_ROOT, "packaging/mac/build.sh"), "utf8");
    const bundleLib = fs.readFileSync(path.join(REPO_ROOT, "packaging/mac/bundle-lib.sh"), "utf8");
    assert.match(buildSh, /bundle-lib\.sh/);
    assert.match(buildSh, /--identifier com\.unswitch\.qemu/);
    assert.equal(bundleLib.includes("LSUIElement"), false, "bundle-lib.sh Info.plist must not set LSUIElement");
    assert.match(bundleLib, /NSInputMonitoringUsageDescription/);
    assert.match(bundleLib, /NSAppleEventsUsageDescription/);
    const launcherSwift = fs.readFileSync(path.join(REPO_ROOT, "packaging/mac/Launcher.swift"), "utf8");
    assert.match(launcherSwift, /SO_REUSEADDR/);
    // Finder calls the launcher by these names, and finds the translation of each entry by its English title.
    const services = [...bundleLib.matchAll(/<key>default<\/key>\s*<string>([^<]+)<\/string>[\s\S]*?<key>NSMessage<\/key>\s*<string>([^<]+)<\/string>/g)];
    assert.deepEqual(services.map(([, title, call]) => [title, call]), [["Send to Unswitch", "sendToUnswitch"], ["Run Unswitch skill…", "runUnswitchSkill"]]);
    const hides = fs.readFileSync(path.join(REPO_ROOT, "packaging/mac/LauncherProof.swift"), "utf8");
    assert.ok(hides.includes(`entries = [${services.map(([, title, call]) => `"${title} - ${call}"`).join(", ")}]`), "the launcher puts these two back into the right-click menu, by the names macOS has for them");
    for (const [, title, call] of services) {
      assert.ok(launcherSwift.includes(`@objc func ${call}(_ pasteboard: NSPasteboard, userData: String?, error: `), call);
      assert.ok(bundleLib.includes(`"${title}" = "%s";`), title);
    }
    // The menu that is an extension of Finder has the same words as those of the other systems.
    for (const locale of ["en", "pt-BR", "bg"]) {
      const words = ["files.send", "files.allSkills"].map(key => `"${message(locale, key)}"`).join(" ");
      assert.ok(bundleLib.includes(`_write_finder_menu_names "$res_dir/${locale}.lproj" ${words}\n`), locale);
    }
    assert.match(launcherSwift, /applicationDockMenu/);
    assert.match(launcherSwift, /Generate Pairing Link…/);
    assert.match(launcherSwift, /org\.nspasteboard\.ConcealedType/);
    assert.match(launcherSwift, /org\.nspasteboard\.TransientType/);
    assert.match(launcherSwift, /trustedMacNodeBinaryPath/);
    assert.match(launcherSwift, /"Install Update"/);
    assert.match(launcherSwift, /posix_spawn\(/);
    assert.match(launcherSwift, /"--json"/);
    assert.equal(launcherSwift.includes("legacyPortFile"), false);
    const trayCs = fs.readFileSync(path.join(REPO_ROOT, "packaging/windows/launcher/TrayContext.cs"), "utf8");
    assert.match(trayCs, /update --check --json/);
    assert.match(trayCs, /--from-tray/);
    assert.match(trayCs, /InstallUpdate/);
    const installIconSh = fs.readFileSync(path.join(REPO_ROOT, "packaging/mac/install-icon.sh"), "utf8");
    assert.match(installIconSh, /has_mac_swiftc/);
    assert.match(installIconSh, /prebuilt_mac_helper_valid/);
    assert.equal(installIconSh.includes("command -v swiftc"), false, "install-icon.sh must not invoke xcrun swiftc shim check");
  });

  it("the menu in Finder lists the skills and hands files over, also while Unswitch is still starting", { skip: process.platform !== "darwin" }, async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-finder-")));
    const root = path.join(dir, "install"), app = path.join(dir, "Unswitch Test.app/Contents"), data = path.join(dir, "data");
    for (const each of [path.join(root, "current/server"), path.join(app, "MacOS"), path.join(app, "Resources"), data]) fs.mkdirSync(each, { recursive: true });
    writeFixtureRuntime(path.join(root, "current/server/boot.mjs"), { hasSessions: true });
    fs.writeFileSync(path.join(app, "Resources/install-root.txt"), `${root}\n${process.execPath}\n`, { mode: 0o644 });
    fs.writeFileSync(path.join(app, "Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.unswitch.test.${process.pid}</string></dict></plist>`);
    const run = promisify(execFile), mac = name => path.join(REPO_ROOT, "packaging/mac", name), menu = path.join(dir, "menu"), launcher = path.join(app, "MacOS/Unswitch");
    const compile = (out, ...args) => run("swiftc", ["-DDEBUG", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, "-module-cache-path", path.join(dir, `modules-${path.basename(out)}`), "-o", out, mac("LauncherProof.swift"), ...args]);
    await Promise.all([
      compile(launcher, mac("Launcher.swift")),
      compile(menu, mac("FinderMenu.swift"), path.join(REPO_ROOT, "tests/FinderMenuChecks.swift")),
    ]);
    const env = { ...process.env, UNSWITCH_FINDER_PORT: `com.unswitch.test.files.${process.pid}` };
    const free = http.createServer().listen(0, "127.0.0.1");
    await once(free, "listening");
    const { port } = free.address();
    await new Promise(done => free.close(done));
    const running = spawn(launcher, ["--background"], { stdio: "ignore", env: { ...env, UNSWITCH_DATA_DIR: data, UNSWITCH_LOG_DIR: path.join(dir, "logs"), UNSWITCH_PORT: String(port), UNSWITCH_TEST_QUIET: "1" } });
    const ended = once(running, "exit");
    t.after(async () => { running.kill("SIGTERM"); await ended; fs.rmSync(dir, { recursive: true, force: true }); });
    const finder = async (...args) => (await run(menu, args, { env })).stdout.trim().split("\n");
    const sent = async () => {
      const file = path.join(data, "sent.json");
      for (let wait = 0; !fs.existsSync(file); wait++) { assert.ok(wait < 200, "the files arrive"); await delay(50); }
      const body = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.rmSync(file);
      return body;
    };
    // The launcher listens before the runtime is up, and keeps the files until then.
    await finder("send", "/Users/alice/Фактура.pdf");
    assert.deepEqual(await sent(), { paths: ["/Users/alice/Фактура.pdf"] });
    assert.deepEqual(await finder("list"), ["Unswitch", "Send to Unswitch", "Умение"]);
    await finder("skill", "/Users/alice/a.pdf", "/Users/alice/b");
    assert.deepEqual(await sent(), { paths: ["/Users/alice/a.pdf", "/Users/alice/b"], skill: "skl_0123456789abcdef" });
    await finder("all", "/Users/alice/a.pdf");
    assert.deepEqual(await sent(), { paths: ["/Users/alice/a.pdf"], choose: true });

    // The command starts the program of the app, which passes everything on to the one that runs.
    fs.symlinkSync(path.dirname(app), path.join(dir, "Unswitch.app"));
    const command = (...args) => run(process.execPath, [path.join(REPO_ROOT, "cli/unswitch.mjs"), ...args], { cwd: dir, env: { ...env, HOME: dir, UNSWITCH_SYSTEM_APPS_DIR: dir, UNSWITCH_HOME: root, UNSWITCH_DATA_DIR: data } });
    assert.equal((await command("skills")).stdout, "skl_0123456789abcdef  Умение\n");
    await command("send", "--skill", "skl_0123456789abcdef", "--", "Фактура.pdf", "--choose");
    assert.deepEqual(await sent(), { paths: [path.join(dir, "Фактура.pdf"), path.join(dir, "--choose")], skill: "skl_0123456789abcdef" });
    const text = command("send", "--text", "--choose");
    text.child.stdin.end("Total: 12 €\n");
    await text;
    assert.deepEqual(await sent(), { text: "Total: 12 €\n", choose: true });
    await assert.rejects(command("send", "--skill", "rm -rf", "--", "a"), /Unswitch did not answer/);
    await assert.rejects(command("send", "--screen"), /use the Unswitch icon in the menu bar/);
  });

  it("S5: keeps pairing credentials out of browser argv across OSes and reads hasSessions on check", async (t) => {
    const token = "b".repeat(64);
    const pairUrl = `http://localhost:8787/#k=${token}`;
    const tmpHandoff = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-pair-handoff-")));
    t.after(() => fs.rmSync(tmpHandoff, { recursive: true, force: true }));
    const handoffDir = path.join(tmpHandoff, "pair");

    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const linChrome = "/usr/bin/google-chrome";
    const winEdge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

    const matrix = [
      { platform: "darwin", mode: "app", existsSync: (p) => p === macChrome, expectedCmd: "/usr/bin/osascript", expectedKind: "chromium-pair" },
      { platform: "darwin", mode: "default", existsSync: (p) => p === macChrome, expectedCmd: "/usr/bin/osascript", expectedKind: "default-pair" },
      { platform: "linux", mode: "app", whichSync: () => linChrome, expectedCmd: linChrome, expectedKind: "chromium-pair" },
      { platform: "linux", mode: "default", whichSync: () => linChrome, expectedCmd: "xdg-open", expectedKind: "default-pair" },
      {
        platform: "win32",
        mode: "app",
        env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
        existsSync: (p) => p === winEdge,
        expectedCmd: winEdge,
        expectedKind: "chromium-pair",
      },
      {
        platform: "win32",
        mode: "default",
        env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
        existsSync: (p) => p === winEdge,
        expectedCmd: "cmd.exe",
        expectedKind: "default-pair",
      },
    ];

    if (process.getuid) {
      assert.throws(() => openBrowserWindow(pairUrl, {
        platform: "linux", env: { XDG_RUNTIME_DIR: tmpHandoff }, statfsSync: () => ({ type: 0 }),
        handoffDir, spawnFn: () => assert.fail("persistent handoff must be refused"),
      }), /private tmpfs/);
      assert.deepEqual(fs.readdirSync(tmpHandoff), []);
    }
    for (const entry of matrix) {
      if (entry.platform === "linux" && !process.getuid) continue;
      const recorded = [];
      let stdin;
      const res = openBrowserWindow(pairUrl, {
        ...entry,
        ...(entry.platform === "linux" ? {
          env: { XDG_RUNTIME_DIR: tmpHandoff },
          statfsSync: (dir) => ({ type: dir.startsWith(tmpHandoff) ? 0x01021994 : 0 }),
        } : {}),
        handoffDir,
        applyWinAcl: false,
        handoffTtlMs: 0,
        spawnFn: (command, args) => {
          recorded.push({ command, args });
          return { on() {}, unref() {}, stdin: { on() {}, end(input) { stdin = input; } } };
        },
      });
      assert.equal(res.kind, entry.expectedKind);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].command, entry.expectedCmd);
      assert.equal(recorded[0].args.some((a) => a.includes(token)), false, "token must never appear in browser argv");
      assert.equal(recorded[0].args.some((a) => a.startsWith("--app=")), false, "never open handoff HTML with --app=file://");
      if (entry.platform === "darwin") {
        assert.equal(res.handoffFilePath, undefined);
        assert.equal(JSON.parse(stdin).url, pairUrl);
        assert.equal(JSON.parse(stdin).appBundle, entry.mode === "app" ? "/Applications/Google Chrome.app" : undefined);
        assert.deepEqual(fs.readdirSync(tmpHandoff), []);
        continue;
      }
      const fileArg = recorded[0].args.find((a) => a.startsWith("file://"));
      assert.ok(fileArg, "pairing launch must pass file:// handoff path");
      assert.ok(res.handoffFilePath && fs.existsSync(res.handoffFilePath));
      if (process.platform !== "win32") {
        const expectedDir = entry.platform === "linux" ? path.join(tmpHandoff, `unswitch-pair-${process.getuid()}`) : handoffDir;
        assert.equal(path.dirname(res.handoffFilePath), expectedDir);
        assert.equal(fs.statSync(expectedDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(res.handoffFilePath).mode & 0o777, 0o600);
      }
      const html = fs.readFileSync(res.handoffFilePath, "utf8");
      assert.match(html, /<meta name="referrer" content="no-referrer">/);
      assert.ok(html.includes(pairUrl));
      res.cleanup();
      assert.equal(fs.existsSync(res.handoffFilePath), false);
    }

    // callLauncherCheck returns hasSessions accurately with verified HMAC
    const secret = "s".repeat(64);
    let nextHasSessions = true;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const proof = hmacSha256Hex(secret, `ok:${body.nonce}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, hasSessions: nextHasSessions, proof }));
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    t.after(() => {
      srv.closeAllConnections?.();
      srv.close();
    });
    const port = srv.address().port;
    assert.deepEqual(await callLauncherCheck(port, secret), { ok: true, hasSessions: true });
    nextHasSessions = false;
    assert.deepEqual(await callLauncherCheck(port, secret), { ok: true, hasSessions: false });
  });

  it("C4/I3/I5/I1/I2/S11/DD4: covers SemVer prereleases, install.sh atomic upgrade & rerun, PID-verified stop, stage-before-stop rollback, and Windows/WSL scripts", async (t) => {
    // 1. C4 + DD4: SemVer 2.0.0 numeric prerelease ordering (single shared implementation)
    const { compareSemver: compareShared, parseSemver, isValidReleaseVersion } = await import("../shared/release-policy.mjs");
    for (const fn of [compareSemver, compareShared]) {
      assert.equal(fn("1.0.0-rc.2", "1.0.0-rc.10"), -1);
      assert.equal(fn("1.0.0-rc.10", "1.0.0-rc.2"), 1);
      assert.equal(fn("1.0.0-2", "1.0.0-10"), -1);
      assert.equal(fn("1.0.0-alpha", "1.0.0-alpha.1"), -1);
      assert.equal(fn("1.0.0-alpha.1", "1.0.0-alpha.beta"), -1);
      assert.equal(fn("1.0.0-alpha.beta", "1.0.0-beta"), -1);
      assert.equal(fn("1.0.0-beta", "1.0.0-rc.1"), -1);
      assert.equal(fn("1.0.0-rc.1", "1.0.0"), -1);
      assert.equal(fn("1.0.0+build.1", "1.0.0+build.2"), 0);
    }
    assert.ok(parseSemver("v1.2.3-rc.10+meta")?.pre.includes("10"));
    assert.equal(isValidReleaseVersion("1.2.3-rc.10"), true);
    assert.equal(isValidReleaseVersion("1.2.3;id"), false);

    // 2. I5: PID ownership verification before fallback stop
    assert.deepEqual(verifyRuntimePidOwner(1), { owned: false });
    assert.deepEqual(verifyRuntimePidOwner(99999, { platform: "linux", expectedUid: 1000, execFileSync: () => "1000 99999 /usr/bin/python3 -m http.server\n" }), { owned: false });
    assert.deepEqual(verifyRuntimePidOwner(99999, { platform: "linux", expectedUid: 1000, execFileSync: () => "0 99999 /usr/bin/node /opt/unswitch/app/current/server/boot.mjs\n" }), { owned: false });
    assert.deepEqual(verifyRuntimePidOwner(4242, { platform: "darwin", expectedUid: 501, execFileSync: () => "501 4242 /usr/local/bin/node --disable-sigusr1 server/boot.mjs\n" }), { owned: true, pgid: 4242, isGroupLeader: true });
    assert.deepEqual(verifyRuntimePidOwner(4242, { platform: "darwin", expectedUid: 501, execFileSync: () => "501 1000 /usr/local/bin/node --disable-sigusr1 server/boot.mjs\n" }), { owned: true, pgid: 1000, isGroupLeader: false });

    // 3. I5: stage-before-stop update skips stop on network failure and keeps current intact on --force same-version
    const updTmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-i5-"));
    t.after(() => fs.rmSync(updTmp, { recursive: true, force: true }));
    let beforePublishCalls = 0;
    const updRoot = path.join(updTmp, "root");
    const rel010 = path.join(updRoot, "releases", "0.1.0");
    fs.mkdirSync(rel010, { recursive: true });
    fs.symlinkSync(rel010, path.join(updRoot, "current"));
    await assert.rejects(
      () =>
        performUpdate({
          installRoot: updRoot,
          currentVersion: "0.1.0",
          manifestBaseUrl: "http://127.0.0.1:1/missing",
          allowLoopbackForTest: true,
          platform: "linux",
          arch: "x64",
          skipNpmInstall: true,
          skipIconRefresh: true,
          onBeforePublish: () => {
            beforePublishCalls++;
          },
        }),
    );
    assert.equal(beforePublishCalls, 0, "failed update must never stop a running instance before staging completes");

    // 4. I3: Real install.sh two-release upgrade + same-version rerun atomically swaps current
    if (process.platform === "darwin" || process.platform === "linux") {
      const shTmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-i3-"));
      t.after(() => fs.rmSync(shTmp, { recursive: true, force: true }));
      const plat = process.platform;
      const arch = process.arch;
      const { shell } = signedCheckout(shTmp);
      const mkRel = (ver) => {
        const relBase = path.join(shTmp, `rel-${ver}`);
        const appSrc = path.join(shTmp, `src-app-${ver}`);
        const guestSrc = path.join(shTmp, `src-guest-${ver}`, `${plat}-${arch}`);
        fs.mkdirSync(path.join(appSrc, "cli"), { recursive: true });
        fs.mkdirSync(path.join(appSrc, "shared"), { recursive: true });
        fs.mkdirSync(guestSrc, { recursive: true });
        fs.mkdirSync(relBase, { recursive: true });
        fs.writeFileSync(path.join(appSrc, "package.json"), JSON.stringify({ name: "unswitch", version: ver }));
        fs.writeFileSync(path.join(appSrc, "cli/unswitch.mjs"), `// ${ver}\n`);
        fs.copyFileSync(path.join(REPO_ROOT, "shared/release-policy.mjs"), path.join(appSrc, "shared/release-policy.mjs"));
        fs.writeFileSync(path.join(guestSrc, "release.json"), JSON.stringify({ version: ver }));
        const appTgz = path.join(relBase, `unswitch-app-v${ver}.tar.gz`);
        const guestTgz = path.join(relBase, `unswitch-guest-${plat}-${arch}.tar.gz`);
        execFileSync("tar", ["-czf", appTgz, "-C", appSrc, "."]);
        execFileSync("tar", ["-czf", guestTgz, "-C", path.join(shTmp, `src-guest-${ver}`), "."]);
        const sha = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
        const sums = `${sha(appTgz)}  ${path.basename(appTgz)}\n${sha(guestTgz)}  ${path.basename(guestTgz)}\n`;
        fs.writeFileSync(path.join(relBase, "SHA256SUMS.txt"), sums);
        fs.writeFileSync(
          path.join(relBase, "release-manifest.json"),
          JSON.stringify({
            repository: "unswitch-agent/unswitch",
            version: ver,
            tag: "v" + ver,
            assets: {
              app: { file: path.basename(appTgz), sha256: sha(appTgz) },
              [`guest-${plat}-${arch}`]: { file: path.basename(guestTgz), sha256: sha(guestTgz) },
            },
          }),
        );
        const manifestPath = path.join(relBase, "release-manifest.json");
        fs.writeFileSync(manifestPath + ".sig", signManifest(fs.readFileSync(manifestPath)));
        return relBase;
      };
      const base1 = mkRel("0.1.0");
      const base2 = mkRel("0.2.0");
      const instRoot = path.join(shTmp, "home/.local/lib/unswitch");
      installNode(instRoot);
      const shEnv = { ...process.env, HOME: path.join(shTmp, "home") };
      execFileSync("sh", [shell, "--no-icon", "--dir", instRoot, "--release-base", base1], { env: shEnv });
      assert.equal(fs.realpathSync(path.join(instRoot, "current")), fs.realpathSync(path.join(instRoot, "releases/0.1.0")));
      execFileSync("sh", [shell, "--no-icon", "--dir", instRoot, "--release-base", base2], { env: shEnv });
      assert.equal(fs.realpathSync(path.join(instRoot, "current")), fs.realpathSync(path.join(instRoot, "releases/0.2.0")));
      assert.equal(JSON.parse(fs.readFileSync(path.join(instRoot, "release.json"), "utf8")).version, "0.2.0");
      // Same-version rerun keeps valid target and updates link atomically
      execFileSync("sh", [shell, "--no-icon", "--dir", instRoot, "--release-base", base2], { env: shEnv });
      assert.equal(JSON.parse(fs.readFileSync(path.join(instRoot, "current/package.json"), "utf8")).version, "0.2.0");

      // Piped execution via stdin (matching curl ... | sh from GitHub) installs cleanly
      const pipedInstRoot = path.join(shTmp, "home-piped/.local/lib/unswitch");
      installNode(pipedInstRoot);
      execFileSync("sh", ["-s", "--", "--no-icon", "--dir", pipedInstRoot, "--release-base", base1], {
        input: fs.readFileSync(shell, "utf8"),
        env: { ...shEnv, HOME: path.join(shTmp, "home-piped") },
      });
      assert.equal(fs.realpathSync(path.join(pipedInstRoot, "current")), fs.realpathSync(path.join(pipedInstRoot, "releases/0.1.0")));
    }

    // 5. I1/I2/I6 + S11/DD4 static layout verification
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "packaging/windows/wsl-runtime.Dockerfile"), "utf8");
    assert.match(dockerfile, /\[automount\]' 'enabled=false'/);
    assert.match(dockerfile, /\[interop\]' 'enabled=false'/);

    const buildWsl = fs.readFileSync(path.join(REPO_ROOT, "packaging/windows/build-wsl-runtime.sh"), "utf8");
    assert.match(buildWsl, /\[automount\].*enabled=false/s);

    const installPs1 = fs.readFileSync(path.join(REPO_ROOT, "install.ps1"), "utf8");
    assert.match(installPs1, /StandardInput\.BaseStream/);
    assert.equal(/wslpath\s+-u/.test(installPs1), false, "install.ps1 must not depend on wslpath/drvfs mounts");
    assert.equal(/mkdir -p \/opt\/unswitch\/app\/releases\/"\$relVer"/.test(installPs1), false, "version must be passed as positional arg, not string-interpolated");
    assert.match(installPs1, /launcher-assets/);
    assert.match(installPs1, /\$LocalRepo\s*=/);
    assert.match(installPs1, /\$WslRootfs\s*=/);
    assert.match(installPs1, /-Version cannot be used with -LocalRepo/);
    assert.match(installPs1, /--exclude=\.git[\s\S]*--exclude=node_modules[\s\S]*--exclude=\.data-\*[\s\S]*--exclude=\.env/);
    assert.match(installPs1, /unswitch-wsl-\$arch\.tar\.gz/);
    assert.match(installPs1, /installMode="\$\{2:-archive\}"/);

    const unswitchPs1 = fs.readFileSync(path.join(REPO_ROOT, "packaging/windows/unswitch.ps1"), "utf8");
    assert.match(unswitchPs1, /UNSWITCH_HOME=\/opt\/unswitch\/app/);
    assert.match(unswitchPs1, /finally\s*\{[\s\S]*Start-Process/i);
    assert.match(unswitchPs1, /launcher-assets/);

    const wslStart = fs.readFileSync(path.join(REPO_ROOT, "packaging/windows/unswitch-wsl-start"), "utf8");
    assert.equal(/\.local\/lib\/unswitch\/current/.test(wslStart), false);
    assert.equal(installHome("linux", {}, "/home/alex", (p) => p === "/opt/unswitch/app/current/package.json"), "/opt/unswitch/app");
  });

  it("installers never prune node_modules, which drops the native PDF canvas under the pinned npm", () => {
    for (const name of ["install.sh", "install.ps1"]) {
      const commands = fs.readFileSync(path.join(REPO_ROOT, name), "utf8").split(/\r?\n/).filter(line => !/^\s*#/.test(line));
      assert.deepEqual(commands.filter(line => /\bnpm(?:_BIN)?"?\s+prune\b/i.test(line)), [], name);
      assert.ok(commands.some(line => /\bnpm(?:_BIN)?"?\s+ci --omit=dev --prefer-offline\b/i.test(line)), name);
    }
  });

  it("rejects an incomplete WSL guest when the installer invokes the verifier through the current symlink", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-wsl-verify-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const current = path.join(root, "current");
    fs.symlinkSync(REPO_ROOT, current, process.platform === "win32" ? "junction" : "dir");
    const guest = path.join(root, "guest");
    fs.mkdirSync(guest);
    const verifier = path.join(current, "server", "guest", "verify-bundle.mjs");
    assert.throws(() => execFileSync(process.execPath, ["--disable-sigusr1", verifier, guest], { stdio: "pipe" }),
      /guest bundle is missing release\.json/);
  });

  it("install.ps1 pins local WSL2 bootstrap assets, cleans staging, and parses cleanly", () => {
    const installPs1 = fs.readFileSync(path.join(REPO_ROOT, "install.ps1"), "utf8");
    const runtimeDockerfile = fs.readFileSync(path.join(REPO_ROOT, "packaging/windows/wsl-runtime.Dockerfile"), "utf8");
    assert.match(installPs1, /ubuntu-base-24\.04\.5-base-amd64\.tar\.gz/);
    assert.match(installPs1, /e77b6f10c2590cef872b33ee9f635a0e3fd1f57fb074c0e52b5c7f56147a0c86/);
    const nodePins = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "packaging/toolchain-pins.json"), "utf8")).node;
    for (const arch of ["x64", "arm64"]) {
      const { file, sha256 } = nodePins.tarballs[`linux-${arch}`];
      assert.ok(installPs1.includes(`https://nodejs.org/dist/v${nodePins.version}/${file}`));
      assert.ok(installPs1.includes(sha256));
    }
    assert.match(installPs1, /install\s+-m\s+0755\s+-o\s+root\s+-g\s+root\s+"\$node_root\/bin\/node"\s+\/usr\/bin\/node/);
    assert.match(installPs1, /--terminate\s+Unswitch/);
    assert.match(installPs1, /if\s*\(-not\s+\$needWslImport\)[\s\S]*pkill/);
    assert.match(installPs1, /if\s*\(\$createdNewWslDistro\)[\s\S]*--unregister\s+Unswitch/);
    assert.match(installPs1, /\$assetStage\s*=\s*Join-Path\s+\$appData/);
    assert.match(installPs1, /rustup toolchain install 1\.95\.0 --profile minimal --no-self-update/);
    assert.match(installPs1, /appendWindowsPath=false/);
    assert.match(installPs1, /mountFsTab=false/);
    assert.match(installPs1, /Ensure-WslConfHardened/);
    assert.match(installPs1, /gcc libc6-dev linux-libc-dev/);
    assert.match(installPs1, /--exclude=server\/files\/build/);
    assert.match(installPs1, /nodeHeaders\.ExitCode -ne 0/);
    assert.match(runtimeDockerfile, /node-dist\/include\/node\/\. \/usr\/include\/node/);
    assert.match(installPs1, /Assert-WslGondolinReady/);
    assert.match(installPs1, /cd -P \/opt\/unswitch\/app\/current && exec \/usr\/bin\/node --disable-sigusr1 server\/guest\/verify-bundle\.mjs \/opt\/unswitch\/guest/);
    const parityChecks = installPs1.split("$parityVerified = Test-WslGuestParity");
    assert.equal(parityChecks.length, 3);
    assert.match(parityChecks[1], /if \(-not \$parityVerified -and -not \$bootstrapWslFromBase\)/);
    assert.match(parityChecks[1], /Sync-WslGuestRuntime -AppArchivePath \$appArchive/);
    assert.match(parityChecks[1], /Sync-WslGuestRuntime -SourceRef \$srcRef/);
    assert.match(parityChecks[1], /Assert-WslGondolinReady/);
    assert.match(parityChecks[2], /^\s+\}\s+if \(-not \$parityVerified\) \{\s+throw/);
    assert.match(installPs1, /--no-remove gocryptfs fuse3/);
    assert.match(installPs1, /function Get-VerifiedLinuxGuestAsset/);
    assert.match(installPs1, /function Get-WslGuestCompatibilityStatus/);
    assert.match(installPs1, /function Sync-WslRootLibexecFromArchive/);
    assert.match(installPs1, /function Install-WslPrebuiltGuest/);
    assert.match(installPs1, /function Restore-WslPrebuiltGuestRollback/);
    assert.match(installPs1, /function Clear-WslPrebuiltGuestRollback/);
    assert.match(installPs1, /Test-SafeTarArchive \$guestArchive/);
    assert.match(installPs1, /--sealed \/opt\/unswitch\/guest\.staging/);
    for (const left of ["--exclude=.claude `", "--exclude=rust/target `", "'--exclude=^marketing' `"]) assert.ok(installPs1.includes(left), left);
    assert.match(installPs1, /verify-bundle\.mjs" \/opt\/unswitch\/guest\.staging/);
    assert.match(installPs1, /chown -R root:root \/opt\/unswitch\/guest\.staging/);
    assert.match(installPs1, /guestStatus -eq 20/);
    assert.match(installPs1, /guestStatus -eq 10/);
    assert.match(runtimeDockerfile, /apt-get install [^\n]*gocryptfs fuse3/);
    assert.match(runtimeDockerfile, /appendWindowsPath=false/);
    assert.match(runtimeDockerfile, /mountFsTab=false/);
    if (process.platform === "win32") {
      const psExe = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      execFileSync(
        psExe,
        [
          "-NoProfile",
          "-Command",
          `$errors = $null; $tokens = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${path.join(REPO_ROOT, "install.ps1").replace(/'/g, "''")}', [ref]$tokens, [ref]$errors); if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.ToString() }; exit 1 }`,
        ],
        { stdio: "pipe" },
      );
    }
  });

  it("installs directly from a local repository clone (--local-repo) on Unix without invoking git, excludes dev state, and restarts a running supervisor", async () => {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    const plat = process.platform;
    const arch = process.arch;
    // Keep the Unix socket below the macOS path limit, even with a long TMPDIR.
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "unswitch-local-repo-"));
    const profile = path.join(tmp, "data");
    const socket = controlSocketPath(profile);
    try {
      const localRepo = path.join(tmp, "local repo checkout");
      const homeDir = path.join(tmp, "home dir");
      const instRoot = path.join(tmp, "install root");
      const poisonBin = path.join(tmp, "poison-bin");
      fs.mkdirSync(localRepo, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(poisonBin, { recursive: true });
      installNode(instRoot);

      const gitPoison = path.join(poisonBin, "git");
      fs.writeFileSync(gitPoison, "#!/bin/sh\necho 'git must not be called for --local-repo' >&2\nexit 99\n");
      fs.chmodSync(gitPoison, 0o755);

      // Populate minimal realistic checkout with spaces in path
      for (const rel of [
        "cli",
        "shared",
        "dist",
        "public",
        "server/guest/build/" + plat + "-" + arch,
        "server/disclosure/build/cmake",
        "server/local-llm/build/cmake",
        "packaging/qemu/build/qemu",
        ".git",
        ".data-dev",
        "node_modules",
      ]) {
        fs.mkdirSync(path.join(localRepo, rel), { recursive: true });
      }
      fs.writeFileSync(path.join(localRepo, "package.json"), JSON.stringify({ name: "unswitch", version: "0.3.0" }));
      for (const dir of ["cli", "shared"]) {
        fs.cpSync(path.join(REPO_ROOT, dir), path.join(localRepo, dir), { recursive: true });
      }
      writeFixtureRuntime(path.join(localRepo, "server/boot.mjs"));
      fs.writeFileSync(path.join(localRepo, "dist/index.html"), "<html>v1</html>\n");
      fs.writeFileSync(path.join(localRepo, ".env.example"), "# sample\n");
      fs.copyFileSync(path.join(REPO_ROOT, "public/logo-symbol.png"), path.join(localRepo, "public/logo-symbol.png"));
      fs.writeFileSync(path.join(localRepo, `server/guest/build/${plat}-${arch}/release.json`), JSON.stringify({ version: "0.3.0" }));

      const browserGuest = `server/guest/build-browser/${plat}-${arch}/image/rootfs.ext4`;
      fs.mkdirSync(path.dirname(path.join(localRepo, browserGuest)), { recursive: true });
      fs.writeFileSync(path.join(localRepo, browserGuest), "browser guest");

      const revBin = path.join(localRepo, "server/disclosure/build/disclosure-reviewer");
      const llmBin = path.join(localRepo, "server/local-llm/build/llama-server");
      fs.writeFileSync(revBin, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(revBin, 0o755);
      fs.writeFileSync(path.join(localRepo, "server/disclosure/build/llama.cpp-LICENSE"), "MIT\n");
      fs.writeFileSync(path.join(localRepo, "server/disclosure/build/cmake/intermediate.o"), "obj");
      fs.writeFileSync(llmBin, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(llmBin, 0o755);
      fs.writeFileSync(path.join(localRepo, "server/local-llm/build/llama.cpp-LICENSE"), "MIT\n");
      fs.writeFileSync(path.join(localRepo, "server/local-llm/build/cmake/intermediate.o"), "obj");

      if (plat === "darwin") {
        const qemuName = arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
        const qemuBin = path.join(localRepo, "packaging/qemu/build/qemu", qemuName);
        fs.writeFileSync(qemuBin, "#!/bin/sh\nexit 0\n");
        fs.chmodSync(qemuBin, 0o755);

        fs.mkdirSync(path.join(localRepo, "server/guest"), { recursive: true });
        fs.writeFileSync(
          path.join(localRepo, "server/guest/verify-qemu.mjs"),
          [
            'import fs from "node:fs";',
            'import path from "node:path";',
            "export function verifyQemuBundle(bundleDir, { qemuDir } = {}) {",
            `  if (!bundleDir || !fs.existsSync(path.join(bundleDir, ${JSON.stringify(qemuName)}))) {`,
            '    throw new Error("Missing qemu binary in " + bundleDir);',
            "  }",
            '  if (!qemuDir || !fs.existsSync(path.join(qemuDir, "build.sh"))) {',
            '    throw new Error("Missing build.sh in " + qemuDir);',
            "  }",
            "}",
            "",
          ].join("\n"),
        );
        const qemuBuildSh = path.join(localRepo, "packaging/qemu/build.sh");
        fs.writeFileSync(qemuBuildSh, '#!/bin/sh\necho "must not rebuild prebuilt qemu" >&2\nexit 98\n');
        fs.chmodSync(qemuBuildSh, 0o755);
      } else {
        // Imported by the CLI updater even when this platform needs no QEMU bundle.
        for (const file of ["server/guest/verify-qemu.mjs", "server/guest/build-inputs.mjs"]) {
          fs.copyFileSync(path.join(REPO_ROOT, file), path.join(localRepo, file));
        }
      }

      // Sensitive/dev-only files that must never be copied into the installed release
      fs.writeFileSync(path.join(localRepo, ".git/HEAD"), "ref: refs/heads/main\n");
      fs.writeFileSync(path.join(localRepo, ".data-dev/state.json"), "{}\n");
      fs.writeFileSync(path.join(localRepo, ".env"), "UNSWITCH_TEST=secret\n");
      fs.writeFileSync(path.join(localRepo, "node_modules/ignored.txt"), "skip");
      // Other checkouts and build output, which can take tens of gigabytes
      const bulky = [".claude/worktrees/other/server/guest/build", "marketing/film", "rust/target/debug"];
      for (const rel of bulky) {
        fs.mkdirSync(path.join(localRepo, rel), { recursive: true });
        fs.writeFileSync(path.join(localRepo, rel, "large.bin"), "skip");
      }

      const shEnv = {
        HOME: homeDir,
        PATH: `${poisonBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        UNSWITCH_DATA_DIR: profile,
        UNSWITCH_LOG_DIR: path.join(tmp, "logs"),
        UNSWITCH_SYSTEM_APPS_DIR: path.join(tmp, "apps"),
        UNSWITCH_PORT: String(21000 + process.pid % 1000),
        UNSWITCH_SKIP_AGENT_DESKTOP: "1",
      };
      const install = (...flags) => execFileSync(
        "sh",
        [path.join(REPO_ROOT, "install.sh"), "--no-icon", ...flags, "--dir", instRoot, "--local-repo", localRepo],
        { env: shEnv, stdio: "pipe", timeout: 30_000 },
      );

      install();
      assert.equal(fs.existsSync(portFilePath(profile)), false);
      assert.equal(fs.existsSync(socket), false);

      const curLink = path.join(instRoot, "current");
      assert.equal(fs.realpathSync(curLink), fs.realpathSync(path.join(instRoot, "releases/0.3.0")));
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(instRoot, "release.json"), "utf8")).version,
        "0.3.0",
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(instRoot, "release.json"), "utf8")).source,
        "local-repo",
      );
      assert.equal(fs.readFileSync(path.join(curLink, "dist/index.html"), "utf8"), "<html>v1</html>\n");
      assert.equal(fs.existsSync(path.join(curLink, ".env.example")), true);
      assert.equal(fs.existsSync(path.join(curLink, `server/guest/build/${plat}-${arch}/release.json`)), true);
      assert.equal(fs.readFileSync(path.join(curLink, browserGuest), "utf8"), "browser guest");
      assert.equal(fs.existsSync(path.join(curLink, "server/disclosure/build/disclosure-reviewer")), true);
      assert.equal(fs.existsSync(path.join(curLink, "server/disclosure/build/llama.cpp-LICENSE")), true);
      assert.equal(fs.existsSync(path.join(curLink, "server/local-llm/build/llama-server")), true);
      if (plat === "darwin") {
        const qemuName = arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
        assert.equal(fs.existsSync(path.join(instRoot, "runtime/qemu", qemuName)), true);
      }

      // Excluded dev/CMake artifacts must be absent
      assert.equal(fs.existsSync(path.join(curLink, ".git")), false);
      assert.equal(fs.existsSync(path.join(curLink, ".data-dev")), false);
      assert.equal(fs.existsSync(path.join(curLink, ".env")), false);
      assert.equal(fs.existsSync(path.join(curLink, "node_modules/ignored.txt")), false);
      assert.equal(fs.existsSync(path.join(curLink, "server/disclosure/build/cmake")), false);
      assert.equal(fs.existsSync(path.join(curLink, "server/local-llm/build/cmake")), false);
      for (const rel of bulky) assert.equal(fs.existsSync(path.join(curLink, rel)), false, rel + " must not be installed");

      const cliShim = path.join(homeDir, ".local/bin/unswitch");
      const cliEnv = { ...shEnv, UNSWITCH_HOME: instRoot };
      const statusText = () => execFileSync(cliShim, ["status"], { env: cliEnv, encoding: "utf8" });
      assert.equal(fs.existsSync(cliShim), true);
      assert.ok((fs.statSync(cliShim).mode & 0o111) !== 0, "CLI shim must be executable");
      const installShSource = fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8");
      assert.match(installShSource, /Uninstall:\s+unswitch uninstall/);

      const dir = path.join(profile, "broker-private");
      const running = async () => {
        const status = await sendControlCommand(socket, { cmd: "status" });
        assert.equal(status.state, "running");
        const marker = path.join(dir, "runtime-ready.json");
        assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
        assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), {
          pid: status.pid, port: status.port, version: "0.3.0", filesReady: true,
        });
        assert.equal(fs.readFileSync(path.join(dir, "fixture-cwd"), "utf8"), fs.realpathSync(curLink));
        return status.pid;
      };

      // A stopped installation must stay stopped through an upgrade.
      install();
      assert.equal(fs.existsSync(portFilePath(profile)), false);
      assert.equal(fs.existsSync(socket), false);

      // A stale PID may point to a different process, even one running in this release directory.
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const other = spawn(process.execPath, ["--disable-sigusr1", "-e", "process.stdin.resume()"], {
        cwd: curLink, env: shEnv, detached: true, stdio: ["pipe", "ignore", "ignore"],
      });
      const exited = once(other, "exit");
      try {
        fs.writeFileSync(portFilePath(profile), `${shEnv.UNSWITCH_PORT} ${other.pid}\n`, { mode: 0o600 });
        install();
        assert.equal(process.kill(other.pid, 0), true);
        assert.equal(fs.existsSync(socket), false);
      } finally {
        other.stdin.end();
        await exited;
        fs.rmSync(portFilePath(profile), { force: true });
      }

      // Use the real CLI supervisor even on macOS. Never open an installed application or browser.
      execFileSync(cliShim, ["_supervise", "--background"], { env: cliEnv, timeout: 30_000 });
      const firstPid = await running();
      const firstRelease = fs.realpathSync(curLink);
      fs.writeFileSync(path.join(localRepo, "dist/index.html"), "<html>v2</html>\n");
      install("--from-source");
      assert.notEqual(fs.realpathSync(curLink), firstRelease, "same-version update must publish a fresh directory");
      assert.equal(fs.readFileSync(path.join(curLink, "dist/index.html"), "utf8"), "<html>v2</html>\n");
      assert.notEqual(await running(), firstPid, "the old broker and its file workers must be replaced");
      assert.throws(() => process.kill(firstPid, 0), { code: "ESRCH" });
      assert.match(statusText(), /Installed build verified, file worker ready/);
      assert.deepEqual(
        fs.readdirSync(path.join(instRoot, "releases")).sort(),
        [firstRelease, fs.realpathSync(curLink)].map(dir => path.basename(dir)).sort(),
        "only the current and the previous version stay",
      );

      // A successful launcher handshake alone cannot prove this release and worker are ready.
      writeFixtureRuntime(path.join(localRepo, "server/boot.mjs"), { reportReady: false });
      assert.throws(() => install(), /startup is unverified/i);
      assert.equal(fs.existsSync(path.join(dir, "runtime-ready.json")), false, "old readiness must be cleared");
      writeFixtureRuntime(path.join(localRepo, "server/boot.mjs"), { version: "0.2.0" });
      assert.throws(() => install(), /does not match the installed release/i);
      assert.match(statusText(), /does not match the installed release/);
      writeFixtureRuntime(path.join(localRepo, "server/boot.mjs"), { filesReady: false });
      assert.throws(() => install(), /file worker/i);
      assert.match(statusText(), /file worker failed/);

      // Error handling cases fail non-zero
      assert.throws(() =>
        execFileSync("sh", [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--dir", instRoot, "--local-repo", path.join(tmp, "missing-dir")], { env: shEnv, stdio: "pipe" }),
      );
      const nonRepo = path.join(tmp, "empty-dir");
      fs.mkdirSync(nonRepo);
      assert.throws(() =>
        execFileSync("sh", [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--dir", instRoot, "--local-repo", nonRepo], { env: shEnv, stdio: "pipe" }),
      );
      assert.throws(() =>
        execFileSync("sh", [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--dir", instRoot, "--local-repo", localRepo, "--release-base", tmp], { env: shEnv, stdio: "pipe" }),
      );
      assert.throws(() =>
        execFileSync("sh", [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--dir", instRoot, "--local-repo", localRepo, "--version", "0.3.0"], { env: shEnv, stdio: "pipe" }),
      );
      assert.throws(() =>
        execFileSync("sh", [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--dir", path.join(localRepo, "nested-install"), "--local-repo", localRepo], { env: shEnv, stdio: "pipe" }),
      );
    } finally {
      if (fs.existsSync(socket)) await sendControlCommand(socket, { cmd: "stop" });
      // The supervisor acknowledges stop before its worker group has exited.
      const deadline = Date.now() + 10_000;
      while (fs.existsSync(portFilePath(profile)) && Date.now() < deadline) await delay(25);
      assert.equal(fs.existsSync(portFilePath(profile)), false, "fixture broker did not stop");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resets macOS TCC privacy permissions cleanly on uninstall using validated bundle IDs", () => {
    const calls = [];
    const resAll = resetMacPrivacyPermissions({
      platform: "darwin",
      execFileSync: (bin, args) => {
        calls.push([bin, args]);
        return "";
      },
    });
    assert.deepEqual(MAC_PRIVACY_BUNDLE_IDS, ["com.unswitch.app"]);
    assert.equal(resAll.attempted, true);
    assert.deepEqual(resAll.reset, ["com.unswitch.app:All"]);
    assert.deepEqual(resAll.failed, []);
    assert.deepEqual(calls, [["/usr/bin/tccutil", ["reset", "All", "com.unswitch.app"]]]);

    // When `reset All` throws, falls back to individual privacy services cleanly.
    const fbCalls = [];
    const resFallback = resetMacPrivacyPermissions({
      platform: "darwin",
      execFileSync: (bin, args) => {
        fbCalls.push([bin, args]);
        if (args[1] === "All" || args[1] === "AppleEvents") throw new Error("tccutil failed");
        return "";
      },
    });
    assert.equal(resFallback.attempted, true);
    assert.deepEqual(resFallback.reset, [
      "com.unswitch.app:Accessibility",
      "com.unswitch.app:ScreenCapture",
      "com.unswitch.app:ListenEvent",
    ]);
    assert.deepEqual(resFallback.failed, ["com.unswitch.app:AppleEvents"]);
    assert.equal(fbCalls.length, 1 + MAC_PRIVACY_TCC_SERVICES.length);

    // Non-macOS skips tccutil completely.
    const linuxCalls = [];
    assert.deepEqual(
      resetMacPrivacyPermissions({ platform: "linux", execFileSync: (...a) => linuxCalls.push(a) }),
      { attempted: false, reset: [], failed: [] },
    );
    assert.deepEqual(linuxCalls, []);

    // Rejects empty / malformed bundle IDs so global `tccutil reset All` is impossible.
    const invalidCalls = [];
    assert.deepEqual(
      resetMacPrivacyPermissions({
        platform: "darwin",
        bundleIds: ["", "   ", "not-a-bundle", "com.foo..bar", "com.foo;rm -rf /"],
        execFileSync: (...a) => invalidCalls.push(a),
      }),
      { attempted: false, reset: [], failed: [] },
    );
    assert.deepEqual(invalidCalls, []);

    // Verify `cli/unswitch.mjs` uninstall calls resetMacPrivacyPermissions before `icon remove`.
    const cliSrc = fs.readFileSync(path.join(REPO_ROOT, "cli/unswitch.mjs"), "utf8");
    const uninstallBlock = cliSrc.slice(cliSrc.indexOf('case "uninstall":'));
    assert.ok(
      uninstallBlock.indexOf("resetMacPrivacyPermissions()") > 0 &&
        uninstallBlock.indexOf("resetMacPrivacyPermissions()") < uninstallBlock.indexOf('runCli(["icon", "remove"])'),
      "uninstall must reset macOS privacy permissions before removing Unswitch.app",
    );
  });

  it("rejects hardlinks, device nodes, escaping/chained symlinks, and CWD release-policy execution", () => {
    const buildTar = (entries) => {
      const blocks = [];
      for (const { name, type = "0", linkname = "", content = "" } of entries) {
        const hdr = Buffer.alloc(512, 0);
        Buffer.from(name, "utf8").copy(hdr, 0, 0, 100);
        Buffer.from("0000755\0", "ascii").copy(hdr, 100);
        Buffer.from("0000000\0", "ascii").copy(hdr, 108);
        Buffer.from("0000000\0", "ascii").copy(hdr, 116);
        const data = Buffer.from(content, "utf8");
        Buffer.from(data.length.toString(8).padStart(11, "0") + "\0", "ascii").copy(hdr, 124);
        Buffer.from("00000000000\0", "ascii").copy(hdr, 136);
        hdr.fill(0x20, 148, 156);
        hdr[156] = type.charCodeAt(0);
        if (linkname) Buffer.from(linkname, "utf8").copy(hdr, 157, 0, 100);
        Buffer.from("ustar\0", "ascii").copy(hdr, 257);
        Buffer.from("00", "ascii").copy(hdr, 263);
        let sum = 0;
        for (let i = 0; i < 512; i += 1) sum += hdr[i];
        Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(hdr, 148);
        blocks.push(hdr);
        if (data.length > 0) {
          const pad = Math.ceil(data.length / 512) * 512;
          const body = Buffer.alloc(pad, 0);
          data.copy(body);
          blocks.push(body);
        }
      }
      blocks.push(Buffer.alloc(1024, 0));
      return Buffer.concat(blocks);
    };

    // Valid relative symlink within bundle passes
    assertSafeTarBuffer(buildTar([
      { name: "lib/tool.js", type: "0", content: "ok" },
      { name: "bin/tool", type: "2", linkname: "../lib/tool.js" },
    ]));

    // Escaping symlink, hardlink, FIFO, traversal through symlinked dir, and chained symlink fail
    assert.throws(() => assertSafeTarBuffer(buildTar([{ name: "bin/evil", type: "2", linkname: "../../etc/passwd" }])), /escapes/);
    assert.throws(() => assertSafeTarBuffer(buildTar([{ name: "a/link", type: "1", linkname: "a/target" }])), /Disallowed tar entry type '1'/);
    assert.throws(() => assertSafeTarBuffer(buildTar([{ name: "a/fifo", type: "6" }])), /Disallowed tar entry type '6'/);
    assert.throws(
      () => assertSafeTarBuffer(buildTar([{ name: "sub", type: "2", linkname: "real" }, { name: "sub/pwn", type: "0", content: "x" }])),
      /traverses symlinked dir/,
    );
    assert.throws(
      () => assertSafeTarBuffer(buildTar([{ name: "a", type: "2", linkname: "b" }, { name: "b", type: "2", linkname: "c" }])),
      /Chained tar symlink/,
    );
    assert.equal(typeof assertSafeTarArchive, "function");

    const installShSource = fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8");
    assert.doesNotMatch(installShSource, /\$\(pwd\)\/shared\/release-policy\.mjs/);
  });

  it("packaging/qemu/build.sh fails fast on missing tools and install.sh reuses installed QEMU or cleans staging on failure", () => {
    if (process.platform === "win32") return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-qemu-preflight-"));
    try {
      // 1. packaging/qemu/build.sh fails immediately before any download when meson/ninja are absent from PATH.
      const fakeBin = path.join(tmp, "bin");
      fs.mkdirSync(fakeBin, { recursive: true });
      const curlPoison = path.join(fakeBin, "curl");
      fs.writeFileSync(curlPoison, '#!/bin/sh\necho "curl must not run before prereq check" >&2\nexit 99\n');
      fs.chmodSync(curlPoison, 0o755);
      for (const tool of ["cmake", "pkg-config", "python3", "patch", "make", "tar", "shasum", "node"]) {
        const stub = path.join(fakeBin, tool);
        fs.writeFileSync(stub, "#!/bin/sh\nexit 0\n");
        fs.chmodSync(stub, 0o755);
      }
      let stderr = "";
      let status = 0;
      try {
        execFileSync("/bin/bash", [path.join(REPO_ROOT, "packaging/qemu/build.sh")], {
          env: { PATH: fakeBin, HOME: tmp, TMPDIR: tmp },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        status = err.status ?? 1;
        stderr = String(err.stderr ?? "");
      }
      assert.notEqual(status, 0);
      assert.match(stderr, /Missing required QEMU build tool\(s\):.*meson.*ninja/);
      assert.match(stderr, /brew install cmake meson ninja pkgconf/);
      assert.doesNotMatch(stderr, /curl must not run/);

      if (process.platform !== "darwin") return;

      // 2. install.sh --local-repo: stale checkout QEMU still falls back to verified installed runtime/qemu,
      // and when neither is valid, failing QEMU build aborts before npm ci and removes the staging directory.
      const plat = "darwin";
      const arch = process.arch === "arm64" ? "arm64" : "x64";
      const qemuName = arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
      const homeDir = path.join(tmp, "home");
      const instRoot = path.join(tmp, "inst");
      const localRepo = path.join(tmp, "repo");
      for (const rel of [
        "cli",
        "shared",
        "dist",
        `server/guest/build/${plat}-${arch}`,
        "server/guest",
        "packaging/qemu/build/qemu",
      ]) {
        fs.mkdirSync(path.join(localRepo, rel), { recursive: true });
      }
      fs.writeFileSync(path.join(localRepo, "package.json"), JSON.stringify({ name: "unswitch", version: "0.3.1" }));
      fs.writeFileSync(path.join(localRepo, "package-lock.json"), "{}\n");
      fs.writeFileSync(path.join(localRepo, "cli/unswitch.mjs"), "// ok\n");
      fs.copyFileSync(path.join(REPO_ROOT, "shared/release-policy.mjs"), path.join(localRepo, "shared/release-policy.mjs"));
      fs.writeFileSync(path.join(localRepo, `server/guest/build/${plat}-${arch}/release.json`), JSON.stringify({ version: "0.3.1" }));
      // Stale local checkout QEMU (missing marker file)
      fs.writeFileSync(path.join(localRepo, "packaging/qemu/build/qemu", qemuName), "#!/bin/sh\nexit 0\n");
      fs.chmodSync(path.join(localRepo, "packaging/qemu/build/qemu", qemuName), 0o755);
      // Pre-installed valid runtime/qemu (has valid.marker)
      fs.mkdirSync(path.join(instRoot, "runtime/qemu"), { recursive: true });
      fs.writeFileSync(path.join(instRoot, "runtime/qemu", qemuName), "#!/bin/sh\nexit 0\n");
      fs.chmodSync(path.join(instRoot, "runtime/qemu", qemuName), 0o755);
      fs.writeFileSync(path.join(instRoot, "runtime/qemu/valid.marker"), "ok\n");
      fs.writeFileSync(
        path.join(localRepo, "server/guest/verify-qemu.mjs"),
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          "export function verifyQemuBundle(bundleDir) {",
          '  if (!fs.existsSync(path.join(bundleDir, "valid.marker"))) throw new Error("stale qemu");',
          "}",
          "",
        ].join("\n"),
      );
      const qemuBuildSh = path.join(localRepo, "packaging/qemu/build.sh");
      fs.writeFileSync(qemuBuildSh, '#!/bin/sh\necho "qemu build triggered" >&2\nexit 77\n');
      fs.chmodSync(qemuBuildSh, 0o755);

      // Stub npm so we can verify npm is called ONLY when QEMU is ready, and never when QEMU build fails.
      const npmMarker = path.join(tmp, "npm-called");
      installNode(instRoot, { npm: `echo "$@" >> ${JSON.stringify(npmMarker)}` });

      const shEnv = { ...process.env, HOME: homeDir, UNSWITCH_SKIP_AGENT_DESKTOP: "1" };

      // Case A: stale checkout QEMU falls back to valid installed runtime/qemu without rebuilding QEMU.
      execFileSync(
        "sh",
        [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--dir", instRoot, "--local-repo", localRepo],
        { env: shEnv, stdio: "pipe" },
      );
      assert.equal(fs.existsSync(path.join(instRoot, "runtime/qemu/valid.marker")), true);

      // Case B: remove valid.marker so both checkout & installed QEMU are stale -> QEMU build fails BEFORE npm ci and cleans staging dir.
      fs.rmSync(path.join(instRoot, "runtime/qemu/valid.marker"));
      fs.rmSync(npmMarker, { force: true });
      let failStderr = "";
      assert.throws(() => {
        try {
          execFileSync(
            "sh",
            [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--dir", instRoot, "--local-repo", localRepo],
            { env: shEnv, stdio: "pipe" },
          );
        } catch (err) {
          failStderr = String(err.stderr ?? "");
          throw err;
        }
      });
      assert.match(failStderr, /qemu build triggered/);
      assert.equal(fs.existsSync(npmMarker), false, "npm ci must not run before QEMU build preflight fails");
      const remaining = fs.readdirSync(path.join(instRoot, "releases")).filter((name) => name.includes(".staging."));
      assert.deepEqual(remaining, [], "failed install must clean up orphaned staging directories");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("install.sh detects missing Linux (Arch/Omarchy & Ubuntu) build/runtime deps, installs with --yes, and fails fast with --no-install-deps", () => {
    if (process.platform === "win32") return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-linux-deps-"));
    try {
      const findSystemTool = (name) => {
        for (const dir of ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"]) {
          const full = path.join(dir, name);
          if (fs.existsSync(full)) return full;
        }
        return null;
      };
      const writeStub = (dir, name, body) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
        fs.chmodSync(file, 0o755);
        return file;
      };
      const buildHermeticBin = (binDir) => {
        fs.mkdirSync(binDir, { recursive: true });
        for (const tool of [
          "sh",
          "bash",
          "awk",
          "basename",
          "cat",
          "chmod",
          "cp",
          "date",
          "dirname",
          "grep",
          "head",
          "ln",
          "mkdir",
          "mktemp",
          "mv",
          "rm",
          "sed",
          "tar",
          "patch",
          "tr",
        ]) {
          const resolved = findSystemTool(tool);
          if (resolved) fs.symlinkSync(resolved, path.join(binDir, tool));
        }
        writeStub(
          binDir,
          "uname",
          'case "${1:-}" in -m) echo x86_64 ;; *) echo Linux ;; esac',
        );
        writeStub(binDir, "id", "echo 1000");
        writeStub(binDir, "sudo", 'exec "$@"');
        writeStub(binDir, "git", 'case "$*" in *rev-parse*) echo testrev123 ;; *) exit 0 ;; esac');
        writeStub(binDir, "curl", "exit 0");
        writeStub(binDir, "xz", "exit 0");
      };

      const localRepo = path.join(tmp, "repo");
      for (const rel of ["cli", "shared", "src", "packaging/guest", "server/disclosure", "server/local-llm"]) {
        fs.mkdirSync(path.join(localRepo, rel), { recursive: true });
      }
      fs.writeFileSync(
        path.join(localRepo, "package.json"),
        JSON.stringify({
          name: "unswitch",
          version: "0.4.0",
          scripts: {
            build: "echo build",
            "build:guest": "echo build-guest",
            "build:reviewer": "echo build-reviewer",
            "build:local-llm": "echo build-llm",
          },
        }),
      );
      fs.writeFileSync(path.join(localRepo, "package-lock.json"), "{}\n");
      fs.writeFileSync(path.join(localRepo, "cli/unswitch.mjs"), "// ok\n");
      fs.copyFileSync(path.join(REPO_ROOT, "shared/release-policy.mjs"), path.join(localRepo, "shared/release-policy.mjs"));
      fs.writeFileSync(path.join(localRepo, "packaging/guest/revision.mjs"), 'export const revision = "testrev123";\n');
      fs.writeFileSync(path.join(localRepo, "server/disclosure/CMakeLists.txt"), "# stub\n");
      fs.writeFileSync(path.join(localRepo, "server/local-llm/CMakeLists.txt"), "# stub\n");

      const fakeGondolinSrc = path.join(tmp, "gondolin-src");
      fs.mkdirSync(path.join(fakeGondolinSrc, "scripts"), { recursive: true });
      const zigLog = path.join(tmp, "zig-install.log");
      writeStub(
        path.join(fakeGondolinSrc, "scripts"),
        "install-zig.sh",
        [
          `echo "install-zig $*" >> ${JSON.stringify(zigLog)}`,
          'ver="${1:-0.17.0}"',
          'out="${ZIG_INSTALL_ROOT}/${ver}/x86_64-linux"',
          'mkdir -p "$out"',
          'printf "#!/bin/sh\\necho %s\\n" "$ver" > "$out/zig"',
          'chmod 0755 "$out/zig"',
        ].join("\n"),
      );

      // Case 1: Arch / Omarchy (`pacman`): --no-install-deps fails fast BEFORE npm ci and prints pacman command.
      const archBin = path.join(tmp, "arch-bin");
      buildHermeticBin(archBin);
      const pacmanLog = path.join(tmp, "pacman.log");
      const npmLog = path.join(tmp, "npm.log");
      writeStub(
        archBin,
        "pacman",
        [
          `echo "pacman $*" >> ${JSON.stringify(pacmanLog)}`,
          `for b in bwrap qemu-system-x86_64 gocryptfs fusermount3 secret-tool zenity cpio lz4 mke2fs debugfs cc c++ cmake cargo; do`,
          `  printf "#!/bin/sh\\nexit 0\\n" > "${archBin}/$b"`,
          `  chmod 0755 "${archBin}/$b"`,
          "done",
          `printf "#!/bin/sh\\necho 'rustc 1.95.0 (test)'\\n" > "${archBin}/rustc"`,
          `chmod 0755 "${archBin}/rustc"`,
        ].join("\n"),
      );
      const archHome = path.join(tmp, "arch-home");
      const archInst = path.join(tmp, "arch-inst");
      installNode(archInst, { npm: `echo "npm $*" >> ${JSON.stringify(npmLog)}` });
      const archZigRoot = path.join(tmp, "arch-zig");
      fs.mkdirSync(archHome, { recursive: true });
      const archEnv = {
        PATH: archBin,
        HOME: archHome,
        TMPDIR: tmp,
        GONDOLIN_BUILD_SOURCE: fakeGondolinSrc,
        ZIG_INSTALL_ROOT: archZigRoot,
        UNSWITCH_SKIP_AGENT_DESKTOP: "1",
      };

      let noInstallStderr = "";
      assert.throws(() => {
        try {
          execFileSync(
            "/bin/sh",
            [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--no-install-deps", "--dir", archInst, "--local-repo", localRepo],
            { env: archEnv, stdio: ["ignore", "pipe", "pipe"] },
          );
        } catch (err) {
          noInstallStderr = String(err.stderr ?? "");
          throw err;
        }
      });
      assert.match(noInstallStderr, /cargo\/rustc \(>= 1\.85\)/);
      assert.match(noInstallStderr, /zig \(>= 0\.17\.0\)/);
      assert.match(noInstallStderr, /sudo pacman -S --needed --noconfirm .*rust/);
      assert.equal(fs.existsSync(pacmanLog), false, "--no-install-deps must not run pacman");
      assert.equal(fs.existsSync(npmLog), false, "must fail fast before npm ci when guest build deps are missing");

      // Case 2: Arch / Omarchy (`pacman`) with outdated system zig (0.14.0) + `--yes` installs packages & verified Zig 0.17.0.
      writeStub(archBin, "zig", "echo 0.14.0");
      execFileSync(
        "/bin/sh",
        [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--yes", "--dir", archInst, "--local-repo", localRepo],
        { env: archEnv, stdio: ["ignore", "pipe", "pipe"] },
      );
      const pacmanInvocations = fs.readFileSync(pacmanLog, "utf8");
      assert.match(pacmanInvocations, /pacman -S --needed --noconfirm/);
      for (const pkg of ["bubblewrap", "cpio", "lz4", "base-devel", "rust", "cmake"]) {
        assert.match(pacmanInvocations, new RegExp(`\\b${pkg}\\b`), `pacman call must include ${pkg}`);
      }
      if (!fs.existsSync("/usr/bin/qemu-system-x86_64") && !fs.existsSync("/usr/local/bin/qemu-system-x86_64")) {
        assert.match(pacmanInvocations, /\bqemu-system-x86\b/);
      }
      assert.match(fs.readFileSync(zigLog, "utf8"), /install-zig 0\.17\.0/);
      assert.equal(fs.existsSync(path.join(archZigRoot, "0.17.0/x86_64-linux/zig")), true);
      const npmCalls = fs.readFileSync(npmLog, "utf8").trim().split("\n");
      assert.ok(npmCalls.includes("npm run build:guest"));
      // The published tree must come from a clean production install (see the npm prune test above).
      assert.match(npmCalls.at(-1), /^npm ci --omit=dev /);

      // Case 3: Arch with `rustup` already present must NOT pass `rust` to pacman (avoids Arch package conflict).
      const rustupBin = path.join(tmp, "rustup-bin");
      buildHermeticBin(rustupBin);
      const rustupPacmanLog = path.join(tmp, "rustup-pacman.log");
      const rustupCmdLog = path.join(tmp, "rustup.log");
      for (const b of ["bwrap", "qemu-system-x86_64", "gocryptfs", "fusermount3", "secret-tool", "zenity", "cpio", "lz4", "mke2fs", "debugfs", "cc", "c++", "cmake"]) {
        writeStub(rustupBin, b, "exit 0");
      }
      writeStub(rustupBin, "zig", "echo 0.17.0");
      writeStub(rustupBin, "pacman", `echo "pacman $*" >> ${JSON.stringify(rustupPacmanLog)}\nexit 0`);
      writeStub(
        rustupBin,
        "rustup",
        [
          `echo "rustup $*" >> ${JSON.stringify(rustupCmdLog)}`,
          `printf "#!/bin/sh\\nexit 0\\n" > "${rustupBin}/cargo"`,
          `chmod 0755 "${rustupBin}/cargo"`,
          `printf "#!/bin/sh\\necho 'rustc 1.95.0 (rustup)'\\n" > "${rustupBin}/rustc"`,
          `chmod 0755 "${rustupBin}/rustc"`,
        ].join("\n"),
      );
      const rustupHome = path.join(tmp, "rustup-home");
      const rustupInst = path.join(tmp, "rustup-inst");
      installNode(rustupInst);
      fs.mkdirSync(rustupHome, { recursive: true });
      execFileSync(
        "/bin/sh",
        [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--yes", "--dir", rustupInst, "--local-repo", localRepo],
        { env: { PATH: rustupBin, HOME: rustupHome, TMPDIR: tmp, UNSWITCH_SKIP_AGENT_DESKTOP: "1" }, stdio: ["ignore", "pipe", "pipe"] },
      );
      assert.equal(fs.existsSync(rustupPacmanLog), false, "pacman must not be invoked when only rustup toolchain is needed");
      assert.match(fs.readFileSync(rustupCmdLog, "utf8"), /rustup toolchain install 1\.95\.0 --profile minimal --no-self-update/);

      // Case 4: Debian/Ubuntu (`apt-get`) installs `rustup` + `build-essential` + `libsecret-tools` instead of old apt `rustc`.
      const aptBin = path.join(tmp, "apt-bin");
      buildHermeticBin(aptBin);
      const aptLog = path.join(tmp, "apt.log");
      const aptRustupLog = path.join(tmp, "apt-rustup.log");
      writeStub(aptBin, "apt-cache", 'case "$*" in *rustup*) exit 0 ;; *) exit 1 ;; esac');
      writeStub(
        aptBin,
        "apt-get",
        [
          `echo "apt-get $*" >> ${JSON.stringify(aptLog)}`,
          'if [ "$1" = "install" ]; then',
          `  for b in bwrap qemu-system-x86_64 gocryptfs fusermount3 secret-tool zenity cpio lz4 mke2fs debugfs cc c++ cmake; do`,
          `    printf "#!/bin/sh\\nexit 0\\n" > "${aptBin}/$b"`,
          `    chmod 0755 "${aptBin}/$b"`,
          "  done",
          `  printf '#!/bin/sh\\necho "rustup $*" >> %s\\nprintf "#!/bin/sh\\\\nexit 0\\\\n" > "%s/cargo"\\nchmod 0755 "%s/cargo"\\nprintf "#!/bin/sh\\\\necho rustc 1.95.0\\\\n" > "%s/rustc"\\nchmod 0755 "%s/rustc"\\n' ${JSON.stringify(aptRustupLog)} "${aptBin}" "${aptBin}" "${aptBin}" "${aptBin}" > "${aptBin}/rustup"`,
          `  chmod 0755 "${aptBin}/rustup"`,
          "fi",
        ].join("\n"),
      );
      writeStub(aptBin, "zig", "echo 0.17.0");
      const aptHome = path.join(tmp, "apt-home");
      const aptInst = path.join(tmp, "apt-inst");
      installNode(aptInst);
      fs.mkdirSync(aptHome, { recursive: true });
      execFileSync(
        "/bin/sh",
        [path.join(REPO_ROOT, "install.sh"), "--no-icon", "--yes", "--dir", aptInst, "--local-repo", localRepo],
        { env: { PATH: aptBin, HOME: aptHome, TMPDIR: tmp, UNSWITCH_SKIP_AGENT_DESKTOP: "1" }, stdio: ["ignore", "pipe", "pipe"] },
      );
      const aptInvocations = fs.readFileSync(aptLog, "utf8");
      assert.match(aptInvocations, /apt-get update/);
      assert.match(aptInvocations, /apt-get install -y .*build-essential/);
      assert.match(aptInvocations, /apt-get install -y .*rustup/);
      assert.match(fs.readFileSync(aptRustupLog, "utf8"), /rustup toolchain install 1\.95\.0 --profile minimal --no-self-update/);

      // Case 5: Real interactive PTY prompt — declining ("n") aborts before pacman/npm; accepting ("y") installs.
      const pythonBin = findSystemTool("python3");
      if (pythonBin) {
        const ptyBin = path.join(tmp, "pty-bin");
        buildHermeticBin(ptyBin);
        const ptyPacmanLog = path.join(tmp, "pty-pacman.log");
        const ptyNpmLog = path.join(tmp, "pty-npm.log");
        for (const b of ["bwrap", "qemu-system-x86_64", "gocryptfs", "fusermount3", "secret-tool", "zenity", "cpio", "lz4", "mke2fs", "debugfs", "cc", "c++", "cmake"]) {
          writeStub(ptyBin, b, "exit 0");
        }
        writeStub(ptyBin, "zig", "echo 0.17.0");
        writeStub(
          ptyBin,
          "pacman",
          [
            `echo "pacman $*" >> ${JSON.stringify(ptyPacmanLog)}`,
            `printf "#!/bin/sh\\nexit 0\\n" > "${ptyBin}/cargo"`,
            `chmod 0755 "${ptyBin}/cargo"`,
            `printf "#!/bin/sh\\necho 'rustc 1.95.0 (pty)'\\n" > "${ptyBin}/rustc"`,
            `chmod 0755 "${ptyBin}/rustc"`,
          ].join("\n"),
        );
        const ptyHome = path.join(tmp, "pty-home");
        const ptyInst = path.join(tmp, "pty-inst");
        installNode(ptyInst, { npm: `echo "npm $*" >> ${JSON.stringify(ptyNpmLog)}` });
        fs.mkdirSync(ptyHome, { recursive: true });
        const runInPty = (reply) => {
          const pyScript = `
import os, pty, select, subprocess, sys
master, slave = pty.openpty()
proc = subprocess.Popen(
    ["/bin/sh", sys.argv[1], "--no-icon", "--dir", sys.argv[2], "--local-repo", sys.argv[3]],
    stdin=slave, stdout=slave, stderr=slave, close_fds=True, start_new_session=True,
)
os.close(slave)
sent = False
out = bytearray()
while True:
    r, _, _ = select.select([master], [], [], 10.0)
    if not r:
        break
    try:
        chunk = os.read(master, 4096)
    except OSError:
        break
    if not chunk:
        break
    out.extend(chunk)
    if not sent and b"[Y/n]" in out:
        os.write(master, (sys.argv[4] + "\\n").encode())
        sent = True
os.close(master)
rc = proc.wait(timeout=15)
sys.stdout.buffer.write(out)
sys.exit(rc)
`;
          try {
            const stdout = execFileSync(
              pythonBin,
              ["-c", pyScript, path.join(REPO_ROOT, "install.sh"), ptyInst, localRepo, reply],
              { env: { PATH: ptyBin, HOME: ptyHome, TMPDIR: tmp, UNSWITCH_SKIP_AGENT_DESKTOP: "1" }, stdio: ["ignore", "pipe", "pipe"] },
            );
            return { status: 0, output: stdout.toString("utf8") };
          } catch (err) {
            return { status: err.status ?? 1, output: String(err.stdout ?? "") + String(err.stderr ?? "") };
          }
        };

        const declined = runInPty("n");
        assert.notEqual(declined.status, 0);
        assert.match(declined.output, /Install missing dependencies now\? \[Y\/n\]/);
        assert.equal(fs.existsSync(ptyPacmanLog), false, "declining prompt must not run pacman");
        assert.equal(fs.existsSync(ptyNpmLog), false, "declining prompt must abort before npm ci");

        const accepted = runInPty("y");
        assert.equal(accepted.status, 0, accepted.output);
        assert.match(accepted.output, /Install missing dependencies now\? \[Y\/n\]/);
        assert.match(fs.readFileSync(ptyPacmanLog, "utf8"), /pacman -S --needed --noconfirm rust/);
        assert.match(fs.readFileSync(ptyNpmLog, "utf8"), /npm run build:guest/);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("install.sh installs and checks QEMU's network firmware on Linux ARM64 only", () => {
    if (process.platform === "win32") return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-qemu-firmware-"));
    const source = fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8");
    const functions = source.slice(source.indexOf("\naugment_tool_path() {"), source.indexOf("\ncheck_os_prereqs() {"));
    assert.match(functions, /\nensure_dependencies\(\) \{/);
    let runs = 0;
    // Runs the script's own dependency check. `qemu` is what the stand-in prints for "-L help".
    const check = ({ arch, manager = "apt-get", qemu, firmwareIn, install = false }) => {
      const dir = path.join(tmp, String(runs++));
      const bin = path.join(dir, "bin");
      const log = path.join(dir, "packages.log");
      const folders = ["share/qemu", "lib/ipxe/qemu"].map(name => path.join(dir, name));
      for (const folder of [bin, ...folders]) fs.mkdirSync(folder, { recursive: true });
      const stub = (name, body = "exit 0") => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      for (const name of ["bwrap", "gocryptfs", "fusermount3", "python3", "secret-tool", "zenity"]) stub(name);
      stub("id", "echo 1000");
      stub("sudo", 'exec "$@"');
      stub(manager, `echo "${manager} $*" >> "${log}"\n: > "${folders[1]}/efi-virtio.rom"`);
      if (qemu) {
        const listed = qemu === "silent" ? "exit 1" : `printf '%s\\n' "${folders[0]}" "${folders[1]}"`;
        stub(arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64", `echo "$*" >> "${dir}/qemu.log"\n${listed}`);
      }
      if (firmwareIn !== undefined) fs.writeFileSync(path.join(folders[firmwareIn], "efi-virtio.rom"), "synthetic");
      // Tools installed on the computer that runs this test must not change the result.
      const isolated = functions.replaceAll("/usr/local/bin", bin).replaceAll("/usr/bin", bin);
      const script = path.join(dir, "check.sh");
      fs.writeFileSync(script, `set -eu
PLAT=linux
ARCH=${arch}
SKIP_DEP_INSTALL=${install ? 0 : 1}
AUTO_APPROVE_DEPS=${install ? 1 : 0}
DEFERRED_ZIG_INSTALL=0
${isolated}
ensure_dependencies 0 0 0 "" 2>&1
`);
      const output = execFileSync("/bin/sh", [script], { env: { PATH: bin, HOME: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      const read = name => fs.existsSync(name) ? fs.readFileSync(name, "utf8").trim().split("\n") : [];
      return { output, packages: read(log), asked: read(path.join(dir, "qemu.log")) };
    };
    try {
      // The folder differs between distributions, so any folder QEMU lists is good enough.
      for (const firmwareIn of [0, 1]) {
        const present = check({ arch: "arm64", qemu: "lists", firmwareIn });
        assert.deepEqual(present, { output: "", packages: [], asked: ["-L help"] });
      }
      assert.equal(check({ arch: "arm64", qemu: "silent" }).output, "", "a QEMU that cannot list its folders is not a missing file");

      const missing = check({ arch: "arm64", qemu: "lists" });
      assert.match(missing.output, /Linux runtime tools: +QEMU network firmware \(efi-virtio\.rom\)\n/);
      assert.match(missing.output, /sudo apt-get install -y ipxe-qemu\n/);
      assert.match(missing.output, /still missing \(QEMU network firmware \(efi-virtio\.rom\)\)/);
      assert.deepEqual(missing.packages, []);

      const repaired = check({ arch: "arm64", qemu: "lists", install: true });
      assert.deepEqual(repaired.packages, ["apt-get update", "apt-get install -y ipxe-qemu"]);
      assert.doesNotMatch(repaired.output, /still missing/);

      for (const [manager, firmware, qemu] of [
        ["apt-get", "ipxe-qemu", "qemu-system-arm ipxe-qemu"],
        ["dnf", "ipxe-roms-qemu", "qemu-system-aarch64"],
        ["pacman", "qemu-common", "qemu-system-aarch64"],
        ["zypper", "qemu-ipxe", "qemu-arm qemu-ipxe"],
      ]) {
        assert.ok(check({ arch: "arm64", manager, qemu: "lists", install: true }).packages.at(-1).endsWith(" " + firmware), manager);
        const fresh = check({ arch: "arm64", manager, install: true });
        assert.ok(fresh.packages.at(-1).endsWith(" " + qemu), manager);
        assert.match(fresh.output, /Linux runtime tools: +qemu-system-aarch64\n/);
      }

      assert.deepEqual(check({ arch: "x64", qemu: "lists" }), { output: "", packages: [], asked: [] });
      const freshX64 = check({ arch: "x64", install: true });
      assert.deepEqual(freshX64.packages, ["apt-get update", "apt-get install -y qemu-system-x86"]);
      assert.doesNotMatch(freshX64.output, /firmware/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("packaging/guest/build.mjs fails fast on missing/outdated tools and prefers verified cached Zig 0.17.0 over older PATH zig", () => {
    if (process.platform === "win32") return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-guest-preflight-"));
    try {
      const writeStub = (dir, name, body) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
        fs.chmodSync(file, 0o755);
      };
      const fakeBin = path.join(tmp, "bin");
      fs.mkdirSync(fakeBin, { recursive: true });
      writeStub(fakeBin, "git", 'echo "git must not run before preflight" >&2\nexit 99');
      for (const tool of ["tar", "patch", "mke2fs", "debugfs", "cc"]) {
        writeStub(fakeBin, tool, "exit 0");
      }
      // Outdated rustc (1.75.0) and outdated zig (0.14.0) on PATH, plus missing cpio and lz4
      writeStub(fakeBin, "cargo", "exit 0");
      writeStub(fakeBin, "rustc", "echo 'rustc 1.75.0 (old)'");
      writeStub(fakeBin, "zig", "echo '0.14.0'");

      const zigRoot = path.join(tmp, "zig-cache");
      const runPreflight = () => {
        try {
          execFileSync(process.execPath, [path.join(REPO_ROOT, "packaging/guest/build.mjs")], {
            env: {
              PATH: fakeBin,
              HOME: tmp,
              TMPDIR: tmp,
              ZIG_INSTALL_ROOT: zigRoot,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          return "";
        } catch (err) {
          return String(err.stderr ?? "");
        }
      };

      const err1 = runPreflight();
      assert.match(err1, /Missing required guest build tool\(s\):/);
      assert.match(err1, /\bcpio\b/);
      assert.match(err1, /\blz4\b/);
      assert.match(err1, /rustc >= 1\.85 \(found rustc 1\.75\.0/);
      assert.match(err1, /zig >= 0\.17\.0 \(found 0\.14\.0\)/);
      assert.doesNotMatch(err1, /git must not run/);
      if (process.platform === "linux") {
        assert.doesNotMatch(err1, /brew install/);
      }

      // Installing verified cached Zig 0.17.0 overrides outdated 0.14.0 on PATH
      const archTag = process.arch === "arm64" ? "aarch64" : "x86_64";
      const osTag = process.platform === "darwin" ? "macos" : "linux";
      const cachedZigDir = path.join(zigRoot, "0.17.0", `${archTag}-${osTag}`);
      fs.mkdirSync(cachedZigDir, { recursive: true });
      writeStub(cachedZigDir, "zig", "echo '0.17.0'");

      const err2 = runPreflight();
      assert.match(err2, /\bcpio\b/);
      assert.doesNotMatch(err2, /zig >= 0\.17\.0/, "cached Zig 0.17.0 must take precedence over older PATH zig");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
