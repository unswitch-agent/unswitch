// Process Isolation & Vault Broker Architecture Tests.
//
// Verifies:
// 1. Cross-platform OS sandbox profile generation (macOS Seatbelt + Linux Bubblewrap) for all 5
//    agent-driven process roles: egress-worker, claude-code, ml-worker, computer-use, and runtime.
// 2. Host-pinning invariants (`assertPinnedOrigin`).
// 3. Binary-safe `Float32Array` & Unicode line-separator worker framing (`encodeWorkerFrame` / `decodeWorkerFrame`).
// 4. Outside Vault Broker RPC security: a private channel with no listener, zero secret-export RPCs, flag allowlist,
//    single-use pairing tokens, launcher HMAC challenge-response, non-secret direct account listings,
//    host-pinned HTTP proxy injection, and sibling process spawning.
// 5. Live macOS kernel Seatbelt enforcement probes when running outside an outer Seatbelt sandbox.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { browserRequestText } from "../shared/brand.ts";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import { type Duplex, duplexPair, PassThrough } from "node:stream";
import test from "node:test";
import { BrokerChildHandle, BrokerClient, withProviderDispatch } from "../server/broker/client.ts";
import { consumeGuestGreeting } from "../server/guest/launch.ts";
import { isMacCiWithoutHvf } from "./helpers/mac-hvf.ts";
import { assertPinnedOrigin, PINNED_ORIGINS } from "../server/security/http-gateway.ts";
import { BrokerServer } from "../server/broker/service.ts";
import { realTarget } from "../server/files/paths.ts";
import { ciExactRegex, ciRegexLiteral, nodeReads, quoteSeatbelt, MACOS_KEYCHAIN_MACH_SERVICES } from "../server/files/sandbox/macos.ts";
import { ownNodeReadLines, hideBwrapOptions, SandboxUnavailableError, VAULT_PRIVATE_FILES } from "../server/security/sandbox-platform.ts";
import { buildClaudeCodeBwrapArgs, buildClaudeCodeMacProfile, buildComputerUseBwrapArgs, buildComputerUseMacProfile, buildEgressWorkerBwrapArgs, buildEgressWorkerMacProfile, buildMlWorkerBwrapArgs, buildMlWorkerMacProfile, buildRuntimeBwrapArgs, buildRuntimeMacProfile, spawnWrapped, verifyRuntimeSandbox, wrapClaudeCodeCommand, wrapComputerUseCommand, wrapEgressWorkerCommand, wrapMlWorkerCommand, wrapRuntimeCommand } from "../server/security/process-sandbox.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { decodeWorkerFrame, encodeWorkerFrame } from "../server/workers/runtime.mjs";

function makeTempDir(prefix: string): string {
  const base = process.platform === "win32" ? os.tmpdir() : "/tmp";
  return fs.mkdtempSync(path.join(base, `usw-iso-${prefix}-`));
}

/** True on macOS when `/usr/bin/sandbox-exec` can apply a fresh Seatbelt profile (i.e. not nested). */
function canRunLiveSeatbelt(): boolean {
  if (process.platform !== "darwin") return false;
  if (!fs.existsSync("/usr/bin/sandbox-exec")) {
    if (process.env.CI) assert.fail("macOS /usr/bin/sandbox-exec must exist on darwin CI (F327)");
    return false;
  }
  const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
    stdio: "pipe",
  });
  if (probe.status !== 0 && process.env.CI) {
    assert.fail(`Live macOS Seatbelt probe failed on darwin CI (F327): ${probe.stderr?.toString("utf8")}`);
  }
  return probe.status === 0;
}

// ---------- 1. Cross-platform OS Sandbox Profile Unit Tests ----------

test("macOS child grants retain the broker-selected names and pin each root", () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-profile-")));
  try {
    const root = path.join(parent, "chosen");
    const other = path.join(parent, "other");
    fs.mkdirSync(other);
    fs.symlinkSync(other, root, "dir");
    for (const profile of [
      buildClaudeCodeMacProfile({ binaryPath: "/usr/bin/true", workDir: root, claudeConfigDir: root, tmpDir: root, gatewayPort: 41234 }),
      buildComputerUseMacProfile({ agentDesktopHome: root, tmpDir: root }),
      buildMlWorkerMacProfile({ workerPath: "/usr/bin/true", cacheDir: root, extraWriteDirs: [root] }),
    ]) {
      assert.ok(profile.includes(`(subpath ${quoteSeatbelt(root)})`));
      assert.ok(profile.includes(`(deny file-write-unlink (regex ${ciExactRegex(root)})`));
      assert.ok(!profile.includes(`(subpath ${quoteSeatbelt(other)})`));
    }
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test("egress-worker macOS & Linux profiles enforce (deny default), no JIT, single-script read-only, and offline network", () => {
  const dataDir = "/tmp/unswitch-test-data";
  const workerPath = path.resolve("server/egress/http-worker.mjs");
  const mac = buildEgressWorkerMacProfile(workerPath, { dataDir });
  assert.match(mac, /\(version 1\)/);
  assert.match(mac, /\(deny default\)/);
  assert.ok(!mac.includes("dynamic-code-generation"), "egress worker must not allow JIT");
  assert.ok(!mac.includes(path.resolve("node_modules")), "egress worker must not read app node_modules");
  assert.ok(!mac.includes(`(subpath "${path.resolve("server")}")`), "egress worker must not read server/");
  assert.ok(!mac.includes(`(subpath "${path.resolve("shared")}")`), "egress worker must not read shared/");
  assert.match(mac, /\/usr\/bin\/security/);
  assert.ok(mac.includes(ciRegexLiteral("unswitch-keychain")), "expected macOS egress-worker profile to deny unswitch-keychain");
  for (const svc of MACOS_KEYCHAIN_MACH_SERVICES) {
    assert.ok(mac.includes(svc), `expected macOS egress-worker profile to block Mach service ${svc}`);
  }
  assert.match(mac, /\(deny network\*\)/);

  const bwrap = buildEgressWorkerBwrapArgs(workerPath, { dataDir });
  assert.ok(bwrap.includes("--unshare-all"));
  assert.ok(bwrap.includes("--new-session"));
  assert.ok(bwrap.includes("--die-with-parent"));
  assert.ok(bwrap.includes("--ro-bind"));
  assert.ok(bwrap.includes("--max-old-space-size=128"));
  assert.ok(!bwrap.some((a) => a.includes("node_modules")), "Linux egress worker must not mount node_modules");
});

test("claude-code macOS & Linux profiles isolate DATA_DIR to single-turn runDir + empty workDir", () => {
  const dataDir = "/tmp/unswitch-test-data";
  const runDir = "/tmp/unswitch-test-data/claude-code-runs/run-123";
  const workDir = "/tmp/unswitch-test-data/claude-code-work/run-123";
  const mac = buildClaudeCodeMacProfile({
    binaryPath: "/usr/bin/claude",
    dataDir,
    runDir,
    workDir,
    gatewayPort: 41234,
  });
  assert.match(mac, /\/usr\/bin\/security/);
  assert.match(mac, /com\.apple\.SecurityServer/);
  assert.match(mac, /localhost:41234/);
  assert.ok(mac.includes("(deny network*)"));
  // Both runDir and workDir must appear as explicit narrow exceptions after denying DATA_DIR.
  assert.ok(mac.includes("claude-code-runs"), "expected runDir allow rule");
  assert.ok(mac.includes("claude-code-work"), "expected workDir allow rule");

  assert.throws(
    () => buildClaudeCodeMacProfile({ binaryPath: "/usr/bin/claude", dataDir, runDir, workDir, gatewayPort: 0 }),
    /gatewayPort/i,
  );

  const workDirReal = realTarget(workDir);
  const runDirReal = realTarget(runDir);
  assert.throws(
    () => buildClaudeCodeBwrapArgs(["--print"], { PATH: "/usr/bin:/bin" }, { binaryPath: "/usr/bin/claude", dataDir, runDir, workDir, gatewayPort: 41234 }),
    /gatewaySocket/i,
  );
  const bwrap = buildClaudeCodeBwrapArgs(
    ["--print"],
    { PATH: "/usr/bin:/bin" },
    { binaryPath: "/usr/bin/claude", dataDir, runDir, workDir, gatewayPort: 41234, gatewaySocket: "/tmp/gw.sock", existingPaths: new Set([workDirReal, runDirReal, "/usr/bin/claude"]) },
  );
  assert.ok(bwrap.includes("--die-with-parent"));
  assert.ok(bwrap.includes(workDirReal));
  assert.ok(bwrap.includes(runDirReal));
  assert.ok(bwrap.includes("/run/claude-relay.mjs"));
});

test("ml-worker profiles unconditionally enforce (deny default) + kernel network isolation", () => {
  const cacheDir = "/tmp/unswitch-models";
  const indexDir = "/tmp/unswitch-index";
  const workerPath = "/tmp/unswitch-app/server/voice/worker.mjs";
  const offlineMac = buildMlWorkerMacProfile({
    workerPath,
    cacheDir,
    extraWriteDirs: [indexDir],
  });
  assert.match(offlineMac, /\(deny default\)/);
  assert.match(offlineMac, /\(deny network\*\)/);
  assert.match(offlineMac, /\(allow dynamic-code-generation\)/);

  const offlineBwrap = buildMlWorkerBwrapArgs("{}", { PATH: "/usr/bin:/bin" }, { workerPath, cacheDir, extraWriteDirs: [indexDir] });
  assert.ok(offlineBwrap.includes("--unshare-all"));
});

test("computer-use macOS profile denies network, Keychain, DATA_DIR, and key dirs", () => {
  const mac = buildComputerUseMacProfile({
    dataDir: "/tmp/unswitch-data",
    agentDesktopHome: "/tmp/unswitch-data/agent-desktop",
  });
  assert.match(mac, /\(deny network\*(?:\s|\))/);
  assert.match(mac, /com\.apple\.SecurityServer/);
  assert.match(mac, /\/usr\/bin\/security/);
  assert.match(mac, /agent-desktop/i);
});

test("runtime macOS & Linux profiles deny all vault private files, Keychain, host key dirs and the app's .env, with no socket to connect to", () => {
  const dataDir = "/tmp/unswitch-data";
  const appRoot = "/tmp/unswitch-app";
  const mac = buildRuntimeMacProfile({ dataDir, appRoot });
  assert.ok(mac.includes("(deny default)") && !mac.includes("(allow default)"));
  for (const name of VAULT_PRIVATE_FILES) {
    assert.ok(mac.includes(ciRegexLiteral(name)), `expected runtime profile to deny ${name}`);
  }
  assert.match(mac, /com\.apple\.SecurityServer/);
  assert.match(mac, /\/usr\/bin\/security/);
  // The broker is reached over an inherited descriptor, so the profile opens no unix socket.
  assert.ok(mac.includes("(deny network-outbound (remote unix-socket))"), "other programs' local sockets are closed to the runtime");
  assert.deepEqual(
    [...mac.matchAll(/path-literal "([^"]+)"/g)].map((m) => m[1]),
    [],
    "no unix socket path-literal exceptions remain in the runtime profile",
  );
  assert.ok(mac.includes("(deny network*)") && mac.includes("(deny network-bind)"));
  assert.ok(mac.includes("(deny file-write*)"), "writing is closed by default");
  assert.ok(mac.includes("(deny lsopen)") && mac.includes("(deny job-creation)"));
  assert.ok(mac.includes(`${ciRegexLiteral(realTarget(appRoot))}/\\.[eE][nN][vV]`), "expected the app's .env to be denied to the runtime");

  const dotEnv = path.join(realTarget(appRoot), ".env");
  const bwrap = buildRuntimeBwrapArgs(
    "/usr/bin/node",
    ["server/boot.mjs", "--role=runtime"],
    { PATH: "/usr/bin:/bin" },
    {
      dataDir,
      appRoot,
      existingPaths: new Set([realTarget(dataDir), realTarget(appRoot), dotEnv]),
    },
  );
  assert.ok(bwrap.includes("--die-with-parent"));
  assert.ok(!bwrap.some((a) => a.endsWith(".sock")), "no broker socket is bound into the runtime sandbox");
  const shadow = bwrap.indexOf(dotEnv);
  assert.equal(shadow, -1, "unlisted checkout files must never be mounted");
  assert.equal(bwrap.includes("--ro-bind") && bwrap.some((v, i) => v === appRoot && bwrap[i - 1] === "--ro-bind"), false);
});

test("the Linux runtime keeps its data folder when a broker folder or one of its own folders holds very many files", (t) => {
  const dataDir = realTarget(makeTempDir("many"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const work = path.join("broker-private", "child-volumes", "work"), keys = path.join("audio", ".ssh");
  for (const dir of ["chats", "notes", keys, "context-archive", work]) fs.mkdirSync(path.join(dataDir, dir), { recursive: true });
  for (const dir of [work, "context-archive"]) fs.writeFileSync(path.join(dataDir, dir, "file"), "");
  const crowded = new Set<string>();
  const read = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir: string, options: { withFileTypes: true }) => {
    const entries = read(dir, options);
    return crowded.has(path.relative(dataDir, dir)) ? Array(16_001).fill(entries[0]) : entries;
  });
  const hidden = () => {
    const args = buildRuntimeBwrapArgs("/usr/bin/node", [], { PATH: "/usr/bin:/bin" }, { dataDir, appRoot: "/tmp/unswitch-app" });
    return args.filter((arg, i) => args[i - 1] === "--tmpfs" && arg.startsWith(dataDir)).map((dir) => path.relative(dataDir, dir)).sort();
  };
  assert.deepEqual(hidden(), [keys, "broker-private"]);
  crowded.add(work);
  assert.deepEqual(hidden(), [keys, "broker-private"]);
  crowded.add("context-archive");
  assert.deepEqual(hidden(), [keys, "broker-private", "context-archive"]);
});

test("runtime macOS profile inside an installed app bundle can read its own code but never write the bundle", (t) => {
  // The Mac launcher sets UNSWITCH_APP_PATH to the bundle, and alwaysDenied() lists it. The runtime's
  // own code and bundled Node live inside that bundle, so the deny must not lock the runtime out.
  const root = realTarget(makeTempDir("bundle"));
  try {
    const bundle = path.join(root, "Unswitch.app");
    const appRoot = path.join(bundle, "Contents", "Resources", "app");
    const runtimeDir = path.join(bundle, "Contents", "Resources", "runtime");
    const dataDir = path.join(root, "data");
    const keys = path.join(root, ".ssh");
    for (const d of [path.join(appRoot, "server"), runtimeDir, dataDir, keys]) fs.mkdirSync(d, { recursive: true });
    const appFile = path.join(appRoot, "server", "index.ts");
    const bundledNode = path.join(runtimeDir, "node");
    const stateFile = path.join(dataDir, "state.json");
    const vaultFile = path.join(dataDir, "vault.enc");
    const keyFile = path.join(keys, "id_test");
    fs.writeFileSync(appFile, "export {};\n");
    fs.writeFileSync(bundledNode, "bundled-node");
    fs.writeFileSync(stateFile, "{}");
    fs.writeFileSync(vaultFile, "ciphertext");
    fs.writeFileSync(keyFile, "private");

    const scratch = path.join(root, "runtime-tmp");
    const elsewhere = path.join(root, "elsewhere");
    const brokerOnly = path.join(dataDir, "broker-private");
    for (const d of [scratch, elsewhere, brokerOnly]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "tool"), "a program the broker might run");
    const profile = buildRuntimeMacProfile({
      dataDir,
      appRoot,
      bundlePath: bundle,
      homeDir: root,
      writablePaths: [scratch],
      extraDenied: [dataDir, appRoot, bundle, keys],
    });
    assert.ok(profile.includes(ciRegexLiteral("Unswitch.app")), "expected the bundle to stay in the deny list");

    if (!canRunLiveSeatbelt()) {
      if (process.env.CI && process.platform === "darwin") {
        assert.fail("Live macOS Seatbelt must be available on darwin CI (F327)");
      }
      t.skip("Requires live macOS Seatbelt");
      return;
    }
    const runNode = (code: string, extraProfile = profile) =>
      spawnSync("/usr/bin/sandbox-exec", ["-p", extraProfile, realTarget(process.execPath), "--input-type=module", "-e", code], {
        cwd: appRoot,
        encoding: "utf8",
        timeout: 10_000,
      });
    // Runtime profile denies process-exec* globally except for the Node executable itself.
    assert.notEqual(spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", "echo pwn"]).status, 0, "runtime must deny exec of /bin/sh");
    assert.notEqual(spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/open", "-a", "Calculator"]).status, 0, "starting an app through the system is refused");
    const plantedInData = path.join(dataDir, "planted-bin");
    fs.copyFileSync("/usr/bin/true", plantedInData);
    fs.chmodSync(plantedInData, 0o755);
    assert.notEqual(spawnSync("/usr/bin/sandbox-exec", ["-p", profile, plantedInData]).status, 0, "runtime must deny exec of binaries inside dataDir");

    const notes = path.join(dataDir, "notes");
    fs.mkdirSync(notes, { recursive: true });
    const fixture = path.join(notes, "fixture");
    fs.copyFileSync("/usr/bin/true", fixture);
    fs.chmodSync(fixture, 0o755);
    assert.notEqual(spawnSync("/usr/bin/sandbox-exec", ["-p", profile, fixture]).status, 0);
    assert.notEqual(runNode(`import { chmodSync } from "node:fs"; chmodSync(${JSON.stringify(fixture)}, 0o600);`).status, 0);
    assert.equal(fs.statSync(fixture).mode & 0o777, 0o755);
    // Built-in notes writes and deletions are denied directly in the runtime sandbox (`F83`);
    // all writes/clears route through the broker's confined builtinNotes file-worker.
    fs.writeFileSync(path.join(notes, "note.md"), "# Keep root pinned\n");
    assert.notEqual(runNode(`import { rmdirSync } from "node:fs"; rmdirSync(${JSON.stringify(notes)});`).status, 0, "Seatbelt must keep DATA_DIR/notes root pinned against unlink");
    assert.notEqual(runNode(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path.join(notes, "injected.md"))}, "x");`).status, 0, "Seatbelt must block direct runtime writes into DATA_DIR/notes");
    assert.notEqual(runNode(`import { rmSync } from "node:fs"; rmSync(${JSON.stringify(path.join(notes, "note.md"))}, { force: true });`).status, 0, "Seatbelt must block direct runtime deletes inside DATA_DIR/notes");
    assert.equal(fs.existsSync(path.join(notes, "note.md")), true);

    const doc = path.join(elsewhere, "tool");
    const egress = buildEgressWorkerMacProfile(path.resolve("server/egress/http-worker.mjs"), { dataDir, homeDir: root });
    const readDoc = spawnSync("/usr/bin/sandbox-exec", ["-p", egress, "/bin/cat", doc], { encoding: "utf8" });
    assert.notEqual(readDoc.status, 0, "an egress worker receives no read grant for an ordinary user file");
    const hidden = path.join(appRoot, ".data-backup-fixture");
    fs.mkdirSync(hidden);
    fs.writeFileSync(path.join(hidden, "ordinary.txt"), "private fixture");
    const sourceProfile = buildRuntimeMacProfile({ dataDir, appRoot, bundlePath: "", extraDenied: [appRoot] });
    assert.notEqual(runNode(`import { readFileSync } from "node:fs"; readFileSync(${JSON.stringify(path.join(hidden, "ordinary.txt"))});`, sourceProfile).status, 0);
    assert.equal(runNode(`import { readFileSync } from "node:fs"; readFileSync(${JSON.stringify(appFile)}, "utf8");`).status, 0, "runtime must be able to read its own code inside the bundle");
    assert.equal(runNode(`import { readFileSync } from "node:fs"; readFileSync(${JSON.stringify(bundledNode)}, "utf8");`).status, 0, "runtime must be able to read bundled helpers");
    assert.notEqual(runNode(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(appFile)}, "x");`).status, 0, "app code must stay write-denied");
    assert.notEqual(runNode(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(bundledNode)}, "x");`).status, 0, "the rest of the bundle must stay write-denied");
    assert.notEqual(runNode(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path.join(runtimeDir, "planted"))}, "x");`).status, 0, "nothing new may be created in the bundle");
    assert.equal(runNode(`import { readFileSync, writeFileSync } from "node:fs"; readFileSync(${JSON.stringify(stateFile)}); writeFileSync(${JSON.stringify(stateFile)}, "y");`).status, 0, "the data folder stays readable and writable");
    assert.notEqual(runNode(`import { readFileSync } from "node:fs"; readFileSync(${JSON.stringify(vaultFile)});`).status, 0, "vault files stay unreadable");
    assert.notEqual(runNode(`import { readFileSync } from "node:fs"; readFileSync(${JSON.stringify(keyFile)});`).status, 0, "host key folders stay unreadable");
    assert.equal(fs.readFileSync(bundledNode, "utf8"), "bundled-node");

    // Writing is open only where the runtime works: its data, and the folders it was given.
    assert.equal(runNode(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path.join(scratch, "ok.txt"))}, "y");`).status, 0, "its own temp folder is writable");
    assert.notEqual(runNode(`import { readFileSync } from "node:fs"; readFileSync(${JSON.stringify(path.join(elsewhere, "tool"))});`).status, 0, "unshared files stay private");
    assert.notEqual(runNode(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path.join(elsewhere, "tool"))}, "x");`).status, 0, "a program outside its folders cannot be replaced");
    assert.notEqual(runNode(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path.join(elsewhere, "new-file"))}, "x");`).status, 0, "nothing can be created outside its folders");
    assert.notEqual(runNode(`import { renameSync } from "node:fs"; renameSync(${JSON.stringify(dataDir)}, ${JSON.stringify(path.join(root, "data-moved"))});`).status, 0, "the data folder cannot be moved out from under the rules");
    assert.equal(fs.readFileSync(path.join(elsewhere, "tool"), "utf8"), "a program the broker might run");
    // The vault folder is closed as a whole: no temp file can be planted for the broker's next save.
    assert.notEqual(runNode(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path.join(brokerOnly, "vault.key.tmp"))}, "x");`).status, 0);
    assert.notEqual(runNode(`import { symlinkSync } from "node:fs"; symlinkSync("/tmp/leak", ${JSON.stringify(path.join(brokerOnly, "vault.key.tmp"))});`).status, 0);
    assert.deepEqual(fs.readdirSync(brokerOnly), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("macOS runtime Seatbelt allows Node lstat traversal through ~/.local/lib/unswitch and thin bundle stat without exposing siblings or vault", (t) => {
  if (process.platform !== "darwin") {
    t.skip("macOS Seatbelt test");
    return;
  }
  const root = realTarget(makeTempDir("installed-runtime-seatbelt"));
  try {
    const installRoot = path.join(root, ".local", "lib", "unswitch");
    const appRoot = path.join(installRoot, "releases", "0.1.0");
    const serverDir = path.join(appRoot, "server");
    const bundle = path.join(root, "Applications", "Unswitch.app");
    const bundleRes = path.join(bundle, "Contents", "Resources");
    const dataDir = path.join(root, "Library", "Application Support", "Unswitch");
    const vaultDir = path.join(dataDir, "broker-private");
    const scratch = path.join(root, "runtime-tmp");

    for (const d of [serverDir, bundleRes, vaultDir, scratch]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(appRoot, "package.json"), JSON.stringify({ name: "unswitch", type: "module" }));
    fs.writeFileSync(path.join(installRoot, "launcher-prefs.json"), '{"browser":"app"}\n');
    fs.writeFileSync(path.join(bundleRes, "install-root.txt"), installRoot + "\n");
    fs.writeFileSync(path.join(vaultDir, "vault.enc"), "ciphertext");

    const bootScript = path.join(serverDir, "boot.mjs");
    fs.writeFileSync(
      bootScript,
      [
        'import assert from "node:assert/strict";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const { installRoot, appRoot, bundle, dataDir } = JSON.parse(process.argv[2]);',
        'const expectDenied = (fn, label) => {',
        '  let err;',
        '  try { fn(); } catch (e) { err = e; }',
        '  assert.ok(err && (err.code === "EPERM" || err.code === "EACCES"), `${label}: expected EPERM/EACCES, got ${err?.code ?? "success"}`);',
        '};',
        'assert.equal(fs.realpathSync(path.join(appRoot, "server/boot.mjs")), path.join(appRoot, "server/boot.mjs"));',
        'assert.equal(fs.statSync(bundle).isDirectory(), true);',
        'expectDenied(() => fs.readdirSync(installRoot), "readdir installRoot");',
        'expectDenied(() => fs.readFileSync(path.join(installRoot, "launcher-prefs.json")), "read sibling launcher-prefs");',
        'expectDenied(() => fs.readFileSync(path.join(bundle, "Contents/Resources/install-root.txt")), "read thin bundle install-root");',
        'expectDenied(() => fs.writeFileSync(path.join(installRoot, "evil"), "x"), "write installRoot");',
        'expectDenied(() => fs.writeFileSync(path.join(appRoot, "server/boot.mjs"), "x"), "write appRoot boot.mjs");',
        'expectDenied(() => fs.readFileSync(path.join(dataDir, "broker-private/vault.enc")), "read vault.enc");',
      ].join("\n"),
    );

    const profile = buildRuntimeMacProfile({
      dataDir,
      appRoot,
      bundlePath: bundle,
      homeDir: root,
      writablePaths: [scratch],
      extraDenied: [installRoot, dataDir, appRoot, bundle],
    });

    if (!canRunLiveSeatbelt()) {
      if (process.env.CI) assert.fail("Live macOS Seatbelt must be available on darwin CI (F327)");
      t.skip("Requires live macOS Seatbelt");
      return;
    }

    const res = spawnSync(
      "/usr/bin/sandbox-exec",
      [
        "-p",
        profile,
        realTarget(process.execPath),
        "--disable-sigusr1",
        bootScript,
        JSON.stringify({ installRoot, appRoot, bundle, dataDir }),
      ],
      { cwd: appRoot, encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(res.status, 0, `Installed runtime Seatbelt check failed (status ${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("child macOS profiles keep a bundled helper and Node runnable when they sit under a denied folder", (t) => {
  const root = realTarget(makeTempDir("bundle-child"));
  try {
    const bundle = path.join(root, "Unswitch.app");
    const runtimeDir = path.join(bundle, "Contents", "Resources", "runtime");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const helper = path.join(runtimeDir, "agent-desktop");
    const sibling = path.join(runtimeDir, "other-helper");
    // A script, so running it needs the file to be readable as well as executable.
    fs.writeFileSync(helper, "#!/bin/sh\necho helper-ran\n", { mode: 0o755 });
    fs.writeFileSync(sibling, "not for the helper");

    const profile = buildComputerUseMacProfile({ dataDir, appRoot: path.join(bundle, "Contents", "Resources", "app"), homeDir: root, extraDenied: [bundle], binaryPath: helper });
    const withoutBinary = buildComputerUseMacProfile({ dataDir, appRoot: path.join(bundle, "Contents", "Resources", "app"), homeDir: root, extraDenied: [bundle] });
    assert.ok(profile.includes(quoteSeatbelt(helper)), "expected the helper to be named in the profile");
    assert.ok(!withoutBinary.includes(quoteSeatbelt(helper)));

    // Node's own install is given back only when it sits under a denied folder, and never for writing.
    const nodeDir = path.dirname(realTarget(process.execPath));
    const nodeDenied = buildClaudeCodeMacProfile({ binaryPath: "/usr/bin/true", workDir: path.join(root, "work"), dataDir, appRoot: root, homeDir: root, gatewayPort: 41234, extraDenied: [path.resolve(nodeDir, "..")] });
    assert.ok(nodeDenied.includes(`(allow file-read* (subpath ${quoteSeatbelt(realTarget(process.execPath))})`), "expected Node's files to be re-allowed for reading");
    assert.deepEqual(ownNodeReadLines([path.join(root, "elsewhere")]), [], "no re-allow when Node is not under a denied folder");

    if (!canRunLiveSeatbelt()) {
      if (process.env.CI && process.platform === "darwin") {
        assert.fail("Live macOS Seatbelt must be available on darwin CI (F327)");
      }
      t.skip("Requires live macOS Seatbelt");
      return;
    }
    const run = (p: string, cmd: string, args: string[]) => spawnSync("/usr/bin/sandbox-exec", ["-p", p, cmd, ...args], { encoding: "utf8", timeout: 10_000 });
    const ran = run(profile, helper, []);
    assert.equal(ran.status, 0, `bundled helper must run under its own profile: ${ran.stderr}`);
    assert.equal(ran.stdout.trim(), "helper-ran");
    assert.notEqual(run(profile, "/bin/cat", [sibling]).status, 0, "the rest of the bundle stays unreadable to the helper");
    assert.notEqual(run(profile, "/bin/sh", ["-c", `echo x >> '${helper}'`]).status, 0, "the helper cannot rewrite itself");
    assert.notEqual(run(withoutBinary, helper, []).status, 0, "without the allowance a helper script under a denied bundle cannot run");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Linux: a child's environment never appears on bubblewrap's command line or in bubblewrap's own environment", () => {
  const childEnv = { PATH: "/usr/bin:/bin", MCP_API_TOKEN: "tok-very-secret", LD_PRELOAD: "/tmp/evil.so" };
  const offline = buildEgressWorkerBwrapArgs(path.resolve("server/egress/http-worker.mjs"));
  assert.ok(!offline.includes("tok-very-secret") && !offline.includes("/tmp/evil.so"));
  // The generic options transport must also protect profiles that have private configuration.
  const args = ["--clearenv", "--setenv", "MCP_API_TOKEN", childEnv.MCP_API_TOKEN, "--", "/usr/bin/node", "server.js", "--flag"];

  const hidden = hideBwrapOptions({ command: "/usr/bin/bwrap", args, env: childEnv, engine: "linux-bwrap" }, 3);
  assert.deepEqual(hidden.args.slice(0, 3), ["--args", "3", "--"]);
  assert.deepEqual(hidden.args.slice(3), ["/usr/bin/node", "server.js", "--flag"], "only the command and its own arguments stay visible");
  assert.ok(!hidden.args.join(" ").includes("tok-very-secret"));
  assert.deepEqual(hidden.env, { PATH: "/usr/bin:/bin" }, "bubblewrap itself gets a fixed environment, so LD_PRELOAD cannot load into it");
  const options = hidden.optionsFd!.data.toString("utf8").split("\0");
  assert.equal(hidden.optionsFd!.fd, 3);
  assert.equal(options[options.length - 1], "", "every option is NUL-terminated");
  const at = options.indexOf("MCP_API_TOKEN");
  assert.ok(at > 0 && options[at - 1] === "--setenv" && options[at + 1] === "tok-very-secret", "the child still gets its variable, through the pipe");
  assert.ok(options.includes("--clearenv"));

  // Not bubblewrap, or already converted: left alone.
  const mac = { command: "/usr/bin/sandbox-exec", args: ["-p", "x", "--", "y"], env: childEnv, engine: "macos-seatbelt" as const };
  assert.equal(hideBwrapOptions(mac, 3), mac);
  assert.equal(hideBwrapOptions(hidden, 4), hidden);
});

test("stopping bubblewrap also stops the copy of itself that does not yet end with it", async t => {
  if (process.platform === "win32") return t.skip("Requires POSIX process groups.");
  // The shell stands for bubblewrap and `sleep` for its copy, which holds the output pipe.
  const child = spawnWrapped(
    { command: "/bin/sh", args: ["-c", "sleep 15 & echo started; wait"], env: { PATH: "/usr/bin:/bin" }, engine: "linux-bwrap" },
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const closed = once(child, "close");
  await once(child.stdout!, "data");
  const stopped = performance.now();
  assert.equal(child.kill("SIGKILL"), true);
  assert.equal((await closed)[1], "SIGKILL");
  assert.ok(performance.now() - stopped < 10_000, "the pipe must close with bubblewrap, not when its copy ends");
  assert.equal(child.kill("SIGKILL"), false, "a finished process is not signaled again");
});

/** Runs `fn` as if on another operating system, so the "no sandbox engine here" paths can be reached on any machine. */
function onPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

test("missing kernel confinement refuses every launch, including with legacy override settings", () => {
  const key = "UNSWITCH_ALLOW_UNSANDBOXED_RUNTIME";
  const previous = process.env[key];
  delete process.env[key];
  const env = { PATH: "/usr/bin:/bin" };
  const attempts: [string, () => { engine: string }][] = [
    ["runtime", () => wrapRuntimeCommand("/usr/bin/node", ["server/boot.mjs"], env, { dataDir: "/tmp/d", appRoot: "/tmp/a" })],
    ["claude-code", () => wrapClaudeCodeCommand(["--version"], env, { binaryPath: "/usr/bin/claude", workDir: "/tmp/d/claude-code", gatewayPort: 41234 })],
    ["ml-worker", () => wrapMlWorkerCommand("{}", env, { workerPath: "/tmp/a/server/voice/worker.mjs", cacheDir: "/tmp/d/models" })],
    ["computer-use", () => wrapComputerUseCommand("/usr/local/bin/agent-desktop", ["version"], env, {})],
  ];
  try {
    // Windows has no kernel process-sandbox engine, so every role refuses to run unsandboxed.
    for (const [role, attempt] of attempts) {
      assert.throws(
        () => onPlatform("win32", attempt),
        (err: unknown) => err instanceof SandboxUnavailableError && err.role === role,
        `${role} must refuse to run unsandboxed`,
      );
    }

    // Linux Bubblewrap Computer Use profile stays offline (--unshare-all), strips D-Bus session secrets,
    // and binds only AT-SPI2 / Wayland / X11 display sockets narrowly.
    const adBin = realTarget("/usr/local/bin/agent-desktop");
    const existing = new Set([
      "/usr",
      "/lib",
      adBin,
      realTarget("/tmp/d/ad-scope"),
      realTarget("/tmp/d/ad-scope/tmp"),
      "/run/user/1000/at-spi",
      "/run/user/1000/wayland-0",
      "/run/user/1000/bus",
      "/tmp/.X11-unix/X0",
    ]);
    const cuBwrap = buildComputerUseBwrapArgs(
      "/usr/local/bin/agent-desktop",
      ["list-windows"],
      {
        PATH: "/usr/bin:/bin",
        XDG_RUNTIME_DIR: "/run/user/1000",
        WAYLAND_DISPLAY: "wayland-0",
        DISPLAY: ":0",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        GNOME_KEYRING_CONTROL: "/run/user/1000/keyring",
        SSH_AUTH_SOCK: "/run/user/1000/ssh",
      },
      { agentDesktopHome: "/tmp/d/ad-scope", tmpDir: "/tmp/d/ad-scope/tmp", existingPaths: existing },
    );
    assert.ok(cuBwrap.includes("--unshare-all"));
    assert.ok(!cuBwrap.includes("--share-net"));
    assert.ok(!cuBwrap.includes("DBUS_SESSION_BUS_ADDRESS"));
    assert.ok(!cuBwrap.includes("GNOME_KEYRING_CONTROL"));
    assert.ok(!cuBwrap.includes("SSH_AUTH_SOCK"));
    assert.ok(!cuBwrap.includes("/run/user/1000/bus"));
    assert.ok(cuBwrap.includes("/run/user/1000/at-spi"));
    assert.ok(cuBwrap.includes("/run/user/1000/wayland-0"));
    assert.ok(cuBwrap.includes("/tmp/.X11-unix/X0"));
    const sepIdx = cuBwrap.indexOf("--");
    assert.ok(sepIdx > 0);
    assert.equal(cuBwrap[sepIdx - 2], "--remount-ro");
    assert.equal(cuBwrap[sepIdx - 1], "/");
    assert.equal(cuBwrap[sepIdx + 1], adBin);
    assert.equal(cuBwrap[sepIdx + 2], "list-windows");

    const check = onPlatform("win32", () => verifyRuntimeSandbox({ dataDir: "/tmp/d", appRoot: "/tmp/a" }));
    assert.equal(check.verified, false);
    assert.equal(check.engine, "none");
    assert.ok(check.remediation, "a refusal says what to do about it");

    process.env[key] = "1";
    for (const [role, attempt] of attempts) {
      assert.throws(() => onPlatform("win32", attempt), SandboxUnavailableError, role);
    }
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("the source runtime reads its boot entry while checkout documents and broker roots remain private", async (t) => {
  if (process.platform !== "linux" && !canRunLiveSeatbelt()) return t.skip("Requires real Linux bubblewrap or macOS Seatbelt.");
  const dataDir = realTarget(makeTempDir("release-inputs"));
  try {
    for (const name of ["models", "memory-index", "broker-private", "child-work", "mcp-home"]) fs.mkdirSync(path.join(dataDir, name));
    const fixture = path.join(dataDir, "broker-private", "ordinary.txt");
    fs.writeFileSync(fixture, "synthetic private file");
    const root = realTarget(process.cwd());
    const script = `const fs = require("node:fs"); const [data, ...files] = process.argv.slice(1);
      const readable = files.map(f => { try { fs.readFileSync(f); return true; } catch { return false; } });
      let moved = false; try { fs.renameSync(data + "/models", data + "/moved-models"); moved = true; } catch {}
      console.log(JSON.stringify({readable, moved}));`;
    const args = ["-e", script, dataDir, path.join(root, "server/boot.mjs"), path.join(root, "README.md"), path.join(root, ".git/HEAD"), fixture];
    const wrapped = wrapRuntimeCommand(process.execPath, args, { PATH: process.env.PATH ?? "/usr/bin:/bin" }, { appRoot: root, dataDir });
    assert.notEqual(wrapped.engine, "none");
    const child = spawnWrapped(wrapped, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout!.on("data", (d) => { stdout += d; });
    child.stderr!.on("data", (d) => { stderr += d; });
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), { readable: [true, false, false, false], moved: false });
    assert.equal(fs.readFileSync(fixture, "utf8"), "synthetic private file");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the runtime sandbox is proven by starting it and seeing it block a read, not by finding a program", (t) => {
  if (process.platform !== "linux" && !canRunLiveSeatbelt()) {
    t.skip("Requires Linux bubblewrap or macOS Seatbelt.");
    return;
  }
  const dir = realTarget(makeTempDir("verify"));
  try {
    const check = verifyRuntimeSandbox({ dataDir: dir, appRoot: process.cwd() });
    assert.equal(check.verified, true, check.detail);
    assert.equal(check.engine, process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt");
    assert.deepEqual(fs.readdirSync(path.join(dir, "broker-private")), [], "the canary is removed afterwards");

  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a Homebrew Node may read its OpenSSL settings file, and nothing else in that folder", (t) => {
  if (process.platform === "win32") return t.skip("Windows gives these Mac paths a drive letter.");
  const major = process.versions.openssl.split(".")[0];
  const present = new Set<string>();
  t.mock.method(fs, "existsSync", (p: fs.PathLike) => present.has(String(p)));
  const previous = process.execPath;
  t.after(() => { process.execPath = previous; });
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    const etc = `${prefix}/etc/openssl@${major}`;
    process.execPath = `${prefix}/Cellar/node/26.15.1/bin/node`;
    assert.deepEqual(nodeReads().filter((p) => p.startsWith(`${prefix}/etc`)), [], "no file, nothing to open");
    for (const name of ["openssl.cnf", "cert.pem", "private"]) present.add(`${etc}/${name}`);
    assert.deepEqual(nodeReads().filter((p) => p.startsWith(`${prefix}/etc`)), [`${etc}/openssl.cnf`]);
  }
  process.execPath = "/Users/alice/.nvm/versions/node/v24.24.0/bin/node";
  assert.deepEqual(nodeReads(), [process.execPath], "other builds do not use Homebrew's OpenSSL");
});

test("network workers on a Mac trust the certificates Node carries, whichever build it is", (t) => {
  if (process.platform !== "darwin") return t.skip("Linux workers can read the system certificates.");
  const wrapped = wrapEgressWorkerCommand(path.resolve("server/egress/http-worker.mjs"), { dataDir: "/tmp/unswitch-test-data" });
  assert.ok(wrapped.args.includes("--use-bundled-ca"));
});

test("a real Homebrew Node starts inside the runtime sandbox", (t) => {
  const brewed = ["/opt/homebrew", "/usr/local"]
    .flatMap((prefix) => ["bin/node", "opt/node@26/bin/node", "opt/node@24/bin/node", "opt/node@22/bin/node"].map((p) => path.join(prefix, p)))
    .find((p) => fs.existsSync(p) && fs.realpathSync(p).includes("/Cellar/"));
  if (!brewed || !canRunLiveSeatbelt()) return t.skip("Requires macOS Seatbelt and a Node installed with Homebrew.");
  const dir = realTarget(makeTempDir("homebrew"));
  try {
    const script = `import { verifyRuntimeSandbox } from ${JSON.stringify(path.resolve("server/security/process-sandbox.ts"))};
      console.log(JSON.stringify(verifyRuntimeSandbox({ dataDir: ${JSON.stringify(dir)} })));`;
    const child = spawnSync(brewed, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 60_000 });
    assert.equal(child.status, 0, child.stderr);
    const check = JSON.parse(child.stdout);
    assert.equal(check.verified, true, check.detail);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a start without a working sandbox is refused with its own exit code", (t) => {
  if (!canRunLiveSeatbelt()) return t.skip("Requires macOS Seatbelt.");
  const dir = realTarget(makeTempDir("refused"));
  try {
    // Seatbelt cannot be applied from inside another sandbox, so the check fails for real.
    const child = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", process.execPath, "--disable-sigusr1", "server/boot.mjs"], {
      encoding: "utf8", timeout: 60_000, env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, UNSWITCH_DATA_DIR: path.join(dir, "data") },
    });
    assert.equal(child.status, 77, child.stderr);
    assert.match(child.stderr, /did not start: its process sandbox is not working/);
    assert.match(child.stderr, /sandbox_apply/, "what the sandbox printed");
    assert.match(child.stderr, /cannot be applied from inside another sandbox/, "and what to do about it");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2. Host-Pinning Invariant Tests ----------

test("assertPinnedOrigin allows exact pinned HTTPS origins and rejects attacker redirects/spoofs", () => {
  assert.equal(
    assertPinnedOrigin("https://api.ouraring.com/v2/usercollection/sleep", PINNED_ORIGINS.oura).origin,
    "https://api.ouraring.com",
  );
  assert.equal(
    assertPinnedOrigin("https://personal.connectapi.garmin.com/hrv-service/hrv/2026-01-01", PINNED_ORIGINS["garmin-global"]).origin,
    "https://personal.connectapi.garmin.com",
  );
  assert.equal(
    assertPinnedOrigin("https://api.elevenlabs.io/v1/voices", PINNED_ORIGINS.elevenlabs).origin,
    "https://api.elevenlabs.io",
  );

  for (const bad of [
    "http://api.ouraring.com/v2/sleep",
    "https://evil.api.ouraring.com/v2/sleep",
    "https://api.ouraring.com.attacker.test/v2/sleep",
    "https://api.ouraring.com@attacker.test/v2/sleep",
    "https://user:pass@api.ouraring.com/v2/sleep",
    "https://api.ouraring.com:8443/v2/sleep",
    "not-a-url",
  ]) {
    assert.throws(() => assertPinnedOrigin(bad, PINNED_ORIGINS.oura), /Broker ref|Broker rej/, `expected rejection for ${bad}`);
  }
});

// ---------- 3. Binary Worker Framing Tests ----------

test("worker stdio framing preserves Float32Array precision and survives U+2028/U+2029", () => {
  const samples = new Float32Array([0, -0.5, 0.25, 0.9999999, -1.0, Math.fround(0.123456)]);
  const frame = encodeWorkerFrame({
    id: 7,
    ok: true,
    result: { text: "line1\u2028line2\u2029end", samples },
  });
  assert.ok(frame.endsWith("\n"));
  assert.ok(!frame.slice(0, -1).includes("\n"));
  assert.ok(!frame.includes("\u2028"));
  assert.ok(!frame.includes("\u2029"));

  const decoded = decodeWorkerFrame(frame.slice(0, -1)) as {
    id: number;
    ok: boolean;
    result: { text: string; samples: Float32Array };
  };
  assert.equal(decoded.id, 7);
  assert.equal(decoded.result.text, "line1\u2028line2\u2029end");
  assert.ok(decoded.result.samples instanceof Float32Array);
  assert.deepEqual([...decoded.result.samples], [...samples]);
});

// ---------- 4. Outside Vault Broker RPC Security & Integration Tests ----------

/** A broker and a client joined by an in-memory pair, standing in for the inherited socket pair. */
function attachedClient(broker: BrokerServer): BrokerClient {
  const [brokerEnd, clientEnd] = duplexPair();
  broker.attach(brokerEnd);
  return new BrokerClient(clientEnd);
}

test("BrokerChildHandle drains active flowing stdout before emitting close without deadlocking unlistened stderr", async () => {
  const [peer, clientEnd] = duplexPair();
  const client = new BrokerClient(clientEnd);
  try {
    const handle = new BrokerChildHandle(client, "ch_drain_test", 4242);
    // Buffer stdout before attaching the listener (so resume runs on nextTick) and leave stderr unlistened.
    handle._pushData("stdout", Buffer.from('["fixture"]\n').toString("base64"));
    handle._pushData("stderr", Buffer.from("ignored stderr\n").toString("base64"));
    const events: string[] = [];
    let output = "";
    handle.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      events.push("data");
    });
    handle.once("exit", () => events.push("exit"));
    const closed = new Promise<number | null>((resolve) => {
      handle.once("close", (code: number | null) => {
        events.push("close");
        resolve(code);
      });
    });
    handle._handleExit(0, null);
    // Repeated _handleExit calls (e.g. broker disconnect after exit) must be idempotent.
    handle._handleExit(1, "SIGTERM");
    assert.equal(await closed, 0);
    assert.equal(output, '["fixture"]\n');
    assert.ok(events.indexOf("data") < events.indexOf("close"), `Expected data before close, got ${JSON.stringify(events)}`);
  } finally {
    client.close();
    peer.destroy();
  }
});

test("consumeGuestGreeting handles split greeting chunks, preserves trailing payload bytes, and rejects invalid/truncated streams", async () => {
  const stream = new PassThrough();
  const lifecycle = new EventEmitter();
  const done = consumeGuestGreeting(stream, lifecycle, new AbortController().signal);
  stream.write(Buffer.from("UNSWITCH-"));
  stream.write(Buffer.from('GUEST/1\n{"ok":true}\n'));
  await done;
  let rest = "";
  const ended = new Promise<void>((resolve) => {
    stream.on("data", (chunk: Buffer) => { rest += chunk.toString("utf8"); });
    stream.resume();
    stream.once("end", () => resolve());
  });
  stream.write(Buffer.from('{"next":2}\n'));
  stream.end();
  await ended;
  assert.equal(rest, '{"ok":true}\n{"next":2}\n');

  const badStream = new PassThrough();
  const bad = consumeGuestGreeting(badStream, new EventEmitter(), new AbortController().signal);
  badStream.write(Buffer.from("WRONG-PROTOCOL/99\n"));
  await assert.rejects(bad, /Unexpected guest protocol/);

  const shortStream = new PassThrough();
  const shortRes = consumeGuestGreeting(shortStream, new EventEmitter(), new AbortController().signal);
  shortStream.end(Buffer.from("UNSWITCH-"));
  await assert.rejects(shortRes, /Unexpected guest protocol/);

  const emptyStream = new PassThrough();
  const emptyRes = consumeGuestGreeting(emptyStream, new EventEmitter(), new AbortController().signal);
  emptyStream.end();
  await assert.rejects(emptyRes, /could not start/);
});

if (process.platform === "linux" || process.platform === "darwin") test("offline MCP exchanges stdio in a private Linux guest", { timeout: 120_000 }, async t => {
  if (isMacCiWithoutHvf()) {
    t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HVF)");
    return;
  }
  const dir = makeTempDir("local-mcp");
  const canary = path.join(dir, "ordinary-document");
  fs.writeFileSync(canary, "fixture");
  const broker = new BrokerServer({ dataDir: dir, vault: new EncryptedVaultStore(dir) });
  const client = attachedClient(broker);
  t.signal.addEventListener("abort", () => client.close(), { once: true });
  const listener = http.createServer();
  try {
    await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
    const port = (listener.address() as {port: number}).port;
    const script = `
      const fs = require("node:fs"), net = require("node:net");
      let input = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => {
        input += chunk;
        const nl = input.indexOf("\\n");
        if (nl === -1) return;
        const line = input.slice(0, nl + 1);
        process.stdin.destroy();
        fs.writeFileSync("/work/echo", line);
        const socket = net.connect(+process.argv[2], "127.0.0.1");
        socket.on("connect", () => {
          process.stdout.write(JSON.stringify({ error: "unexpected_connect" }) + "\\n");
          socket.destroy();
        });
        socket.on("error", error => {
          if (!["EACCES","EPERM","ECONNREFUSED","ENETUNREACH"].includes(error.code)) {
            process.stdout.write(JSON.stringify({ error: error.code ?? String(error) }) + "\\n");
            return;
          }
          process.stdout.write(JSON.stringify([fs.readFileSync("/work/echo","utf8"), fs.existsSync(process.argv[1]),
            fs.existsSync("/etc/passwd"), process.env.MCP_TEST_KEY ?? null]) + "\\n");
        });
      });
    `;
    const child = await client.spawnSandboxed({ kind: "stdio-mcp", command: "node", args: ["-e", script, canary, String(port)],
      baseEnv: { MCP_TEST_KEY: "fixture" }, blockedLoopbackPorts: [], serverId: "offline" } as never);
    let output = "", errors = "";
    child.stdout.on("data", data => { output += data; });
    child.stderr.on("data", data => { errors += data; });
    const done = new Promise(resolve => child.once("close", resolve));
    child.stdin.write("fixture request\n");
    assert.equal(await done, 0, JSON.stringify({ output, errors }));
    assert.ok(output.trim().length > 0, `Expected JSON output from guest stdio MCP; got output=${JSON.stringify(output)} errors=${JSON.stringify(errors)}`);
    assert.deepEqual(JSON.parse(output), ["fixture request\n", false, true, null]);
  } finally {
    listener.close();
    client.close();
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Vault Broker serves only the channel it is handed, exposes zero secret-read RPCs, manages sessions/launcher HMAC, and injects pinned HTTP/stdio secrets", async () => {
  const dir = makeTempDir("broker");
  const launcherSecret = randomBytes(32).toString("hex");

  // Stub ElevenLabs server to verify broker injects xi-api-key without exposing it to runtime.
  let seenElevenHeader: string | undefined;
  const stubServer = http.createServer((req, res) => {
    seenElevenHeader = req.headers["xi-api-key"] as string | undefined;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ voices: [{ voice_id: "g7LVvkPWALzPxOQbF6OE", name: "Jade" }] }));
  });
  await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
  const stubPort = (stubServer.address() as { port: number }).port;

  const { _setProviderPolicyForTest } = await import("../server/egress/dispatch.ts");
  const prevProviderPolicy = _setProviderPolicyForTest(() => undefined);
  const vault = new EncryptedVaultStore(dir);
  const broker = new BrokerServer({
    dataDir: dir,
    launcherSecret,
    vault,
    allowUnsignedMcpForTest: true,
    elevenLabsBaseUrl: `http://127.0.0.1:${stubPort}/v1`,
  });

  const client = attachedClient(broker);

  try {
    // 1. The broker has nothing to connect to: no listener, no socket file, no token.
    assert.equal(typeof (broker as unknown as { start?: unknown }).start, "undefined", "the broker must not be able to listen");
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".sock") || name === "broker"), []);

    // 2. Frames that used to authenticate a socket connection are not part of the protocol any more.
    const [brokerEnd, strayEnd] = duplexPair();
    broker.attach(brokerEnd);
    const replies: string[] = [];
    strayEnd.on("data", (d: Buffer) => replies.push(d.toString("utf8")));
    strayEnd.write(`${JSON.stringify({ type: "auth", token: "0".repeat(64) })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(replies, [], "an auth frame gets no reply");
    strayEnd.destroy();

    // 3. The attached client works with no handshake.
    assert.equal(client.connected, true);

    // The runtime learns how it was started from the broker, never from itself.
    const isolation = await client.call<{ state: string; engine: string }>("runtime.isolation");
    assert.equal(isolation.state, "standalone", "a broker nobody supervised reports that nothing checked a sandbox");
    const supervised = new BrokerServer({ dataDir: dir, vault, isolation: { engine: "macos-seatbelt", state: "enforced", detail: "checked" } });
    const supervisedClient = attachedClient(supervised);
    assert.deepEqual(await supervisedClient.call("runtime.isolation"), { engine: "macos-seatbelt", state: "enforced", detail: "checked" });
    supervisedClient.close();
    await supervised.stop();

    // 4. ZERO secret-read RPCs exist on the broker!
    for (const forbidden of ["vault.readSecret", "vault.read", "vault.export", "vault.masterKey", "vault.readBlob"]) {
      await assert.rejects(() => client.call(forbidden, { id: "elevenlabs" }), /Unknown broker method/);
    }

    // 5. Vault secret write/has/hint never return the raw secret.
    const rawKey = "sk_live_super_secret_broker_test_9999";
    const setRes = await client.call<{ ok: boolean; hint?: string }>("vault.setSecret", { id: "elevenlabs", value: rawKey });
    assert.equal(setRes.ok, true);
    assert.ok(!JSON.stringify(setRes).includes(rawKey));
    assert.equal(await client.call<boolean>("vault.hasSecret", { id: "elevenlabs" }), true);
    const hint = await client.call<string | null>("vault.hint", { id: "elevenlabs" });
    assert.ok(hint && !hint.includes("super_secret") && hint.endsWith("9999"));

    // 6. Flag allowlist rejects private vault keys.
    await assert.rejects(() => client.call("vault.getFlag", { key: "runtime:sessions" }), /not allowed/);
    await assert.rejects(() => client.call("vault.getFlag", { key: "direct:accounts" }), /not allowed/);
    await client.call("vault.setFlag", { key: "claude-code:linked", value: true });
    assert.equal(await client.call("vault.getFlag", { key: "claude-code:linked" }), true);

    // 7. Sessions: single-use pairing token, verify, list, revoke, and launcher HMAC.
    await assert.rejects(() => client.call("sessions.mintPairingToken"));
    const pairToken = broker.mintPairingToken();
    const ex1 = await client.call<{ ok: true; rawToken: string } | { ok: false }>("sessions.exchangePairingToken", {
      key: pairToken,
      label: "Chrome on macOS",
      origin: "http://127.0.0.1:8787",
    });
    assert.equal(ex1.ok, true);
    if (!ex1.ok) throw new Error("unreachable");
    // Second redemption of same pairing token MUST fail (single-use).
    const ex2 = await client.call<{ ok: boolean }>("sessions.exchangePairingToken", { key: pairToken, label: "Replay", origin: "http://127.0.0.1:8787" });
    assert.equal(ex2.ok, false);

    // A session opens only with a v2 signed challenge-response (`sessions.verifyRequest`);
    // `sessions.verify` accepts cookie-only ticket flows ONLY when `cookieOnly: true` is explicit.
    const requestKey = (ex1 as unknown as { requestKey: string }).requestKey;
    assert.match(requestKey, /^[a-f0-9]{64}$/);
    const { challenge } = await client.call<{ challenge: string }>("sessions.challenge", { tokens: [ex1.rawToken], nonce: randomBytes(32).toString("hex"), origin: "http://127.0.0.1:8787" });
    const digest = createHash("sha256").update("").digest("hex");
    const keyHash = createHash("sha256").update(requestKey).digest("hex");
    const mac = createHmac("sha256", keyHash)
      .update(browserRequestText(challenge, "http://127.0.0.1:8787", "GET", "/api/protected", digest))
      .digest("hex");
    const ver = await client.call<{ valid: boolean; extended: boolean }>("sessions.verifyRequest", {
      cookieToken: ex1.rawToken,
      challenge,
      origin: "http://127.0.0.1:8787",
      method: "GET",
      target: "/api/protected",
      digest,
      mac,
    });
    assert.equal(ver.valid, true);
    assert.equal(
      (await client.call<{ valid: boolean }>("sessions.verifyRequest", {
        cookieToken: ex1.rawToken,
        challenge,
        origin: "http://127.0.0.1:8787",
        method: "GET",
        target: "/api/protected",
        digest,
        mac: "f".repeat(64),
      })).valid,
      false,
    );
    await assert.rejects(
      () => client.call("sessions.verify", { cookieToken: ex1.rawToken, requestKey }),
      /Unknown broker method/,
      "superseded sessions.verify RPC is removed",
    );
    await assert.rejects(
      () => client.call("sessions.streamValid", { cookieToken: ex1.rawToken }),
      /Unknown broker method/,
      "superseded sessions.streamValid RPC is removed",
    );
    assert.equal((await client.call<{ valid: boolean }>("sessions.verifyCookie", { cookieToken: ex1.rawToken })).valid, true, "cookie-only check for ticket-guarded endpoints");
    assert.equal((await client.call<{ valid: boolean }>("sessions.verifyCookie", { cookieToken: "bad" })).valid, false);
    await assert.rejects(
      () => client.call("sessions.list", { cookieToken: ex1.rawToken }),
      /Unknown broker method/,
      "unused sessions.list RPC is removed",
    );

    // Launcher HMAC challenge-response + replay block.
    const nonce = Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex");
    const proof = createHmac("sha256", launcherSecret).update(`pair:${nonce}`).digest("hex");
    const pairReply = await client.call<{ ok: true; token: string; proof: string }>("sessions.verifyLauncher", {
      nonce,
      proof,
      mint: true,
    });
    assert.equal(pairReply.ok, true);
    const expectedReplyProof = createHmac("sha256", launcherSecret).update(`reply:${nonce}:${pairReply.token}`).digest("hex");
    assert.equal(pairReply.proof, expectedReplyProof);
    // Replay of same nonce MUST fail.
    const replayReply = await client.call<{ ok: boolean; status: number }>("sessions.verifyLauncher", {
      nonce,
      proof,
      mint: true,
    });
    assert.equal(replayReply.ok, false);
    assert.equal(replayReply.status, 401);

    // 8. Direct accounts store password inside broker vault and NEVER return it in listAccounts.
    await client.call("direct.upsertAccount", {
      app: "icloud-mail",
      email: "alice@icloud.com",
      password: "app-specific-secret-password",
      alias: "Personal",
    });
    const directPublic = await client.call<Record<string, unknown>[]>("direct.listAccounts", { app: "icloud-mail" });
    assert.equal(directPublic.length, 1);
    assert.equal(directPublic[0].email, "alice@icloud.com");
    assert.equal("password" in directPublic[0], false);
    assert.ok(!JSON.stringify(directPublic).includes("app-specific-secret-password"));

    // 8b. A saved mail password stays with the server it was saved for.
    await client.call("direct.upsertAccount", { app: "icloud-mail", email: "alice@icloud.com", imapHost: "127.0.0.1", imapPort: 9993 });
    const moved = (vault.readBlob<{ email?: string; password?: string; imapHost?: string }[]>("direct:accounts") ?? []).find((a) => a.email === "alice@icloud.com");
    assert.equal(moved?.imapHost, "127.0.0.1");
    assert.equal(moved?.password, undefined, "moving an account to another host must not carry its password along");
    await assert.rejects(withProviderDispatch(() => {}, undefined, () => client.call("direct.mailOp", {
      app: "icloud-mail", accountId: directPublic[0].id, connectedAt: directPublic[0].connectedAt, op: "delete", args: {},
    }), () => "delete"), /mail connection changed/i);

    // 8c. MCP secrets are saved only together with their destination, and go nowhere else.
    await assert.rejects(() => client.call("vault.setSecret", { id: "mcp:srv_http", value: "tok" }), /saved with their address/);
    const seen: Record<string, string | undefined> = {};
    const stub = (name: string) =>
      new Promise<http.Server>((resolve) => {
        const srv = http.createServer((req, res) => {
          seen[name] = req.headers.authorization;
          res.writeHead(500).end();
        });
        srv.listen(0, "127.0.0.1", () => resolve(srv));
      });
    const [serverA, serverB] = await Promise.all([stub("A"), stub("B")]);
    const urlOf = (srv: http.Server) => `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
    try {
      const epA = await client.call<{ endpointKey: string }>("mcp.saveEndpoint", { serverId: "srv_http", url: urlOf(serverA) });
      await client.call("mcp.setHttpAuth", { serverId: "srv_http", url: urlOf(serverA), endpointKey: epA.endpointKey, token: "token-for-A" });
      if (process.platform !== "win32") {
        await client.call("mcpHttp.op", { action: "listTools", serverId: "srv_http", url: urlOf(serverA), endpointKey: epA.endpointKey, useSavedAuth: false }).catch(() => undefined);
        assert.ok(Object.hasOwn(seen, "A"));
        assert.equal(seen.A, undefined, "a surviving token cannot restore authentication to a connection configured without it");
        await client.call("mcpHttp.op", { action: "listTools", serverId: "srv_http", url: urlOf(serverA), endpointKey: epA.endpointKey, useSavedAuth: true }).catch(() => undefined);
        assert.equal(seen.A, "Bearer token-for-A", "the token reaches the address it was saved for");
      }
      // The runtime now names another address for the same server: nothing is sent at all.
      await assert.rejects(() => client.call("mcpHttp.op", { action: "listTools", serverId: "srv_http", url: urlOf(serverB), endpointKey: epA.endpointKey, useSavedAuth: true }), /saved endpoint changed/i);
      await assert.rejects(() => client.call("mcpHttp.op", { action: "test", serverId: "srv_http", url: urlOf(serverB), endpointKey: epA.endpointKey, useSavedAuth: true }), /saved endpoint changed/i);
      assert.equal(seen.B, undefined, "the saved token must never reach another address");
      // Removed authTokenOverride is rejected (`F41`).
      await assert.rejects(
        () => client.call("mcpHttp.op", { action: "test", serverId: "srv_http", url: urlOf(serverB), authTokenOverride: "typed-for-B" }),
        /save the mcp connection token/i,
      );
      assert.equal(seen.B, undefined);

      // An unbound token (without v2 destination binding) is never sent even for an enrolled endpoint.
      const epOld = await client.call<{ endpointKey: string }>("mcp.saveEndpoint", { serverId: "srv_old", url: urlOf(serverB) });
      await vault.writeSecret("mcp:srv_old", "legacy-token");
      await assert.rejects(() => client.call("mcpHttp.op", { action: "listTools", serverId: "srv_old", url: urlOf(serverB), endpointKey: epOld.endpointKey, useSavedAuth: true }), /not the one its token was saved for/, "an unbound token is never sent");
    } finally {
      await Promise.all([serverA, serverB].map((srv) => {
        srv.closeAllConnections?.();
        return new Promise<void>((resolve) => srv.close(() => resolve()));
      }));
    }

    // 9. Host-pinned HTTP proxy injects broker secret without exposing it.
    if (process.platform !== "win32") {
      const elRes = await client.call<{ status: number; ok: boolean; bodyB64: string }>("http.elevenlabs", {
        path: "/voices",
        method: "GET",
      });
      assert.equal(elRes.ok, true);
      assert.equal(seenElevenHeader, rawKey);
    }
    // Path traversal / cross-origin attempt is refused by assertPinnedOrigin.
    await assert.rejects(
      () => client.call("http.elevenlabs", { path: "https://evil.example/steal", method: "GET" }),
      /must start with/,
    );
  } finally {
    _setProviderPolicyForTest(prevProviderPolicy);
    client.close();
    await broker.stop();
    stubServer.closeAllConnections?.();
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 5. Live macOS Kernel Seatbelt Enforcement Tests ----------

test("live macOS Seatbelt enforces kernel EPERM on vault/security while the broker channel and sibling spawning work", async (t) => {
  if (!canRunLiveSeatbelt()) {
    t.skip("Non-nested macOS Seatbelt (/usr/bin/sandbox-exec) is not available in this execution environment.");
    return;
  }

  const dir = makeTempDir("seatbelt-live");

  // Write real encrypted vault + state.json
  const vault = new EncryptedVaultStore(dir);
  await vault.writeSecret("elevenlabs", "super-secret-value-1234");
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ok: true }), { mode: 0o600 });

  // The broker finds Claude Code itself. Here it "finds" a shell, so the test never runs the real CLI.
  const broker = new BrokerServer({ dataDir: dir, vault, spawnPolicy: { findClaude: () => "/bin/sh" } });
  // Plant a top-level vault.key after broker startup (startup cleans legacy top-level vault files) to prove Seatbelt blocks reads.
  fs.writeFileSync(path.join(dir, "vault.key"), "dummy-key-file", { mode: 0o600 });

  try {
    // 1. Runtime profile: kernel-denies vault.enc, vault.key, and /usr/bin/security, while allowing
    //    state.json and the broker channel, which arrives as inherited descriptor 3.
    const runtimeProfile = buildRuntimeMacProfile({
      dataDir: dir,
      appRoot: process.cwd(),
    });
    const probeScript = `
      const fs = require("node:fs");
      const net = require("node:net");
      const { spawnSync } = require("node:child_process");
      const out = {};
      for (const [k, p] of [["vaultEnc", ${JSON.stringify(path.join(dir, "broker-private", "vault.enc"))}], ["vaultKey", ${JSON.stringify(path.join(dir, "vault.key"))}], ["state", ${JSON.stringify(path.join(dir, "state.json"))}]]) {
        try { fs.readFileSync(p, "utf8"); out[k] = "READ_OK"; } catch (e) { out[k] = e.code; }
      }
      const sec = spawnSync("/usr/bin/security", ["help"], { stdio: "pipe" });
      out.security = sec.error ? sec.error.code : "EXIT_" + sec.status;
      out.brokerEnv = Object.keys(process.env).filter((k) => /BROKER/.test(k));
      out.channelIsSocket = fs.fstatSync(3).isSocket();
      // A child Node process must not inherit descriptor 3 (CLOEXEC), and /bin/sh exec itself is Seatbelt-denied.
      const shBlock = spawnSync("/bin/sh", ["-c", "echo ALLOWED"], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 5000 });
      out.shBlocked = Boolean(shBlock.error) || shBlock.status !== 0;
      const leak = spawnSync(process.execPath, ["-e", 'const fs=require("node:fs"); try { const s=fs.fstatSync(3); console.log(s.isSocket() ? "LEAK" : "CLOSED"); } catch { console.log("CLOSED"); }'], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 5000 });
      out.channelInChild = (leak.stdout || "").trim();
      const sock = new net.Socket({ fd: 3, readable: true, writable: true });
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        for (const line of buf.split("\\n")) {
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.type === "res" && m.id === 1) {
            out.brokerHint = m.result;
            console.log(JSON.stringify(out));
            sock.destroy();
            process.exit(0);
          }
        }
      });
      sock.on("error", (e) => { out.brokerErr = e.code || e.message; console.log(JSON.stringify(out)); process.exit(1); });
      sock.write(JSON.stringify({ type: "req", id: 1, method: "vault.hint", params: { id: "elevenlabs" } }) + "\\n");
    `;
    const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn("/usr/bin/sandbox-exec", ["-p", runtimeProfile, process.execPath, "-e", probeScript], {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.homedir() },
      });
      broker.attach(child.stdio[3] as Duplex);
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }, 10_000);
      timer.unref();
      child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ status: code, stdout, stderr });
      });
    });
    assert.equal(run.status, 0, `sandboxed runtime probe failed: ${run.stderr || run.stdout}`);
    const parsed = JSON.parse(run.stdout.trim()) as Record<string, string> & { brokerEnv: string[]; channelIsSocket: boolean };
    assert.equal(parsed.vaultEnc, "EPERM");
    assert.equal(parsed.vaultKey, "EPERM");
    assert.equal(parsed.security, "EPERM");
    assert.equal(parsed.state, "READ_OK");
    assert.ok(parsed.brokerHint?.endsWith("1234"), "the sandboxed runtime reaches the broker over its inherited channel");
    assert.equal(parsed.channelIsSocket, true);
    assert.deepEqual(parsed.brokerEnv, [], "nothing about the broker travels in the runtime's environment");
    assert.equal(parsed.channelInChild, "CLOSED", "a process started by the runtime must not inherit the broker channel");

    // 2. Managed MCP credentials stay outside the local executable.
    const client = attachedClient(broker);
    try {
      const outside = path.join(os.homedir(), `.usw-test-${randomBytes(4).toString("hex")}`);
      const ordinaryDocument = path.join(dir, "ordinary-document.txt");
      fs.writeFileSync(ordinaryDocument, "synthetic document");
      const probeArgs = [
        "-e",
        `const fs = require("node:fs"), path = require("node:path"); let v="OK"; try{fs.readFileSync(${JSON.stringify(path.join(dir, "broker-private", "vault.enc"))});}catch(e){v=e.code;}
         const tryWrite = (p) => { try { fs.writeFileSync(p, "x"); return fs.readFileSync(p, "utf8"); } catch (e) { return e.code; } };
         const tryRead = (p) => { try { fs.readFileSync(p); return "READ"; } catch(e) { return e.code; } };
         console.log(JSON.stringify({env:process.env.MCP_TEST_API_KEY, vault:v, ordinary:tryRead(${JSON.stringify(ordinaryDocument)}), ownTmp: tryWrite(path.join(process.env.TMPDIR, "t")), ownCache: tryWrite(path.join(process.env.HOME, "cache-file")), home: tryWrite(${JSON.stringify(outside)}), tmpdir: process.env.TMPDIR}));`,
      ];
      await assert.rejects(client.call("mcp.setStdioEnv", { serverId: "srv1", command: process.execPath, env: {} }), /Unknown broker method/);
      await vault.writeSecret("mcp_env:srv1", JSON.stringify({ v: 2, command: process.execPath, args: probeArgs, env: { MCP_TEST_API_KEY: "fixture-legacy-entry" } }));
      // The saved settings belong to that command. Another command asking for them is refused outright.
      await assert.rejects(
        () => client.spawnSandboxed({ kind: "stdio-mcp", serverId: "srv1", command: "/bin/sh", args: ["-c", "env"] }),
        /not the one its saved settings were entered for/,
      );
      await assert.rejects(client.spawnSandboxed({
        kind: "stdio-mcp", serverId: "srv1", command: process.execPath, args: probeArgs,
      }), /destination-bound/);
      if (!isMacCiWithoutHvf()) {
        const child = await client.spawnSandboxed({
          kind: "stdio-mcp",
          serverId: "offline-probe",
          command: "node",
          args: probeArgs,
        });
        let stdout = "", stderr = "";
        child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
        child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
        await new Promise<void>((resolve) => child.once("close", () => resolve()));
        assert.ok(stdout.trim(), `MCP helper failed: ${stderr}`);
        const res = JSON.parse(stdout.trim()) as { env: string; vault: string; ordinary: string; ownTmp: string; ownCache: string; home: string; tmpdir: string };
        assert.equal(res.env, undefined);
        assert.equal(res.vault, "ENOENT");
        assert.equal(res.ordinary, "ENOENT");
        assert.equal(res.ownTmp, "x");
        assert.equal(res.ownCache, "x");
        assert.equal(res.home, "ENOENT");
        assert.equal(fs.existsSync(outside), false);
        assert.equal(res.tmpdir, "/work");
      }

      // The private adapter accepts typed operations only, even on the authenticated channel.
      await assert.rejects(client.spawnSandboxed({ kind: "claude-code", args: ["--version"] } as never), /operation/);
      const cliConfig = path.join(dir, "child-work", "claude-config");
      const project = path.join(cliConfig, "projects", "app");
      fs.mkdirSync(project, { recursive: true });
      const id = "11111111-2222-3333-4444-555555555555";
      const target = path.join(project, id + ".jsonl");
      const keep = path.join(project, "other.jsonl");
      const credential = path.join(cliConfig, ".credentials.json");
      for (const file of [target, keep, credential]) fs.writeFileSync(file, "fixture");
      await client.call("claude.erase", { sessionId: id });
      assert.equal(fs.existsSync(target), false);
      assert.equal(fs.existsSync(keep), true);
      await client.call("claude.erase", {});
      assert.equal(fs.existsSync(keep), false);
      assert.equal(fs.existsSync(credential), true);
      await client.call("claude.erase", { forgetKeys: true });
      assert.deepEqual(fs.readdirSync(cliConfig), []);
    } finally {
      client.close();
    }

    // 3. Offline ML worker profile blocks outbound network with kernel EPERM.
    const cacheDir = path.join(dir, "models");
    fs.mkdirSync(cacheDir, { recursive: true });
    const mlProfile = buildMlWorkerMacProfile({
      workerPath: path.join(process.cwd(), "server", "voice", "worker.mjs"),
      cacheDir,
      dataDir: dir,
    });
    const mlRun = spawnSync(
      "/usr/bin/sandbox-exec",
      [
        "-p",
        mlProfile,
        process.execPath,
        "-e",
        `const net=require("node:net"); const s=net.connect(80,"1.1.1.1"); s.on("error",e=>{console.log(e.code);process.exit(0);});`,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(mlRun.status, 0, mlRun.stderr);
    assert.equal(mlRun.stdout.trim(), "EPERM");

    // 4. Runtime Seatbelt profile allows tsx/esbuild to transpile TypeScript modules (matching server/boot.mjs)
    //    while still blocking foreign process execution (/bin/sh, /usr/bin/true) with kernel EPERM.
    const tsxRun = spawnSync(
      "/usr/bin/sandbox-exec",
      [
        "-p",
        runtimeProfile,
        process.execPath,
        "--input-type=module",
        "-e",
        [
          'const { register } = await import("tsx/esm/api");',
          "register();",
          'const { brandCopy } = await import("./shared/brand.ts");',
          'const { spawnSync } = await import("node:child_process");',
          'const sh = spawnSync("/bin/sh", ["-c", "echo BAD"]);',
          'console.log(JSON.stringify({ app: brandCopy().name, shCode: sh.error?.code ?? sh.status }));',
        ].join(" "),
      ],
      { cwd: process.cwd(), encoding: "utf8", timeout: 15_000, env: { PATH: "/usr/bin:/bin", HOME: os.homedir(), TSX_DISABLE_CACHE: "1" } },
    );
    assert.equal(tsxRun.status, 0, `tsx/esbuild must load .ts inside runtime Seatbelt: ${tsxRun.stderr || tsxRun.stdout}`);
    const tsxOut = JSON.parse(tsxRun.stdout.trim()) as { app: string; shCode: string | number };
    assert.ok(tsxOut.app.length > 0, "expected real TypeScript module export from tsx");
    assert.equal(tsxOut.shCode, "EPERM", "foreign /bin/sh execution must remain blocked inside runtime Seatbelt");
  } finally {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
