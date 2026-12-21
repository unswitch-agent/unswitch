// Runs only in the disposable, already-imported CI distro. Exercise the actual release
// archive and Linux entry point with ephemeral keys. Deny all desktop operations.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { callLauncherPair, findFreePort } from "../cli/supervisor.mjs";
import { signWinHostReply, verifyWinHostRequest, WIN_HOST_PREFIX } from "../server/broker/win-host-bridge.ts";
import { checkPairedSession } from "./smoke-session.mjs";
import { fileFilterSetup } from "./ci-wsl.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const wsl = join(process.env.SystemRoot, "System32", "wsl.exe");
const args = ["-d", "Unswitch", "-u", "unswitch", "--exec"];
const dir = join(process.env.RUNNER_TEMP, "release-app");
const archives = readdirSync(dir).filter(file => /^unswitch-app-.*\.tar\.gz$/.test(file));
assert.equal(archives.length, 1);
const nodeVersion = JSON.parse(readFileSync("packaging/toolchain-pins.json", "utf8")).node.version;
const port = await findFreePort();
assert.ok(port);
const root = "/opt/unswitch/app/smoke-" + randomBytes(12).toString("hex");
const setup = fileFilterSetup(readFileSync("install.ps1", "utf8"));
execFileSync(wsl, ["-d", "Unswitch", "-u", "root", "--exec", "/bin/sh", "-s"], {
  input: setup + "\n", stdio: ["pipe", "inherit", "inherit"], timeout: 120_000,
});
const inputFile = openSync(join(dir, archives[0]), "r");
try {
  // Pass archive bytes over stdin, without enabling Windows mounts or interoperability.
  execFileSync(wsl, [...args, "/bin/sh", "-ec", `
    umask 077
    test "$(/usr/bin/node --version)" = "v$2"
    mkdir "$1"
    cd "$1"
    tar -xzf -
    ONNXRUNTIME_NODE_INSTALL_CUDA=skip /usr/bin/npm ci --omit=dev --no-audit --no-fund
    LD_PRELOAD=$PWD/server/files/build/file-filter.node /usr/bin/node -e 'require("./server/files/build/file-filter.node")'
    /usr/bin/node --disable-sigusr1 server/guest/verify-bundle.mjs /opt/unswitch/guest
  `, "_", root, nodeVersion], { stdio: [inputFile, "inherit", "inherit"], timeout: 300_000 });
  const secret = randomBytes(32).toString("hex");
  const child = spawn(wsl, [...args, "/usr/bin/env", "UNSWITCH_PORT=" + port, "UNSWITCH_APP_ROOT=" + root,
    "UNSWITCH_DATA_DIR=" + root + "-data", "UNSWITCH_LAUNCHER_SECRET_STDIN=1", "UNSWITCH_MASTER_KEY_STDIN=1",
    "UNSWITCH_WIN_HOST_BRIDGE=1", "/usr/local/libexec/unswitch-wsl-start"], { stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.write(secret + "\n\n"); // No legacy DPAPI key on a fresh installation.
  const slots = new Map();
  let recovery;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    if (!line.startsWith(WIN_HOST_PREFIX)) return;
    const frame = JSON.parse(line.slice(WIN_HOST_PREFIX.length));
    assert.ok(verifyWinHostRequest(secret, frame));
    const request = JSON.parse(frame.body);
    let response;
    if (frame.op === "storage_recovery") {
      if (request.offer) {
        assert.ok(!recovery && /^[a-f0-9]{64}$/.test(request.offer));
        recovery = request.offer;
      }
      response = { code: recovery };
    } else if (frame.op === "storage_slot") {
      assert.match(request.slot, /^[a-f0-9]{32}$/);
      if (request.create) {
        assert.ok(recovery && !slots.has(request.slot));
        slots.set(request.slot, randomBytes(32).toString("hex"));
      }
      response = { key: slots.get(request.slot) };
    }
    const ok = Boolean(response);
    const body = JSON.stringify(response ?? { error: "Host operations disabled during CI." });
    const mac = signWinHostReply(secret, frame.id, ok, body);
    child.stdin.write(JSON.stringify({ type: "reply", id: frame.id, ok, body, mac }) + "\n");
  });
  try {
    let token;
    for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
      token = await callLauncherPair(port, secret, true, 1500);
      if (token) break;
      await delay(250);
    }
    assert.ok(token, "Windows launcher pairing failed");
    assert.equal(slots.size, 1);
    const origin = "http://127.0.0.1:" + port;
    assert.equal((await fetch(origin)).status, 200);
    assert.equal((await fetch(origin + "/api/bootstrap")).status, 401);
    const { runtime } = await checkPairedSession(origin, token);
    assert.equal(runtime.keyring, "windows-dpapi");
    assert.equal(runtime.vaultLocked, false);
    assert.equal(runtime.isolation.state, "enforced");
    console.log("Managed Windows release passed launcher pairing, browser proof and sandbox checks.");
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
} finally {
  closeSync(inputFile);
  execFileSync(wsl, [...args, "/bin/rm", "-rf", "--", root, root + "-data"], { timeout: 30_000 });
}
