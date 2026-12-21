import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";
import { alwaysDenied, isSecretFile, realTarget } from "../server/files/paths.ts";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { FileHelperConnection } from "../server/files/sandbox/helper-connection.ts";
import { probeLocalFileSandbox } from "../server/files/sandbox/local-probe.ts";
import {
  _setHelperReadyTimeoutForTest,
  _setSandboxStatusForTest,
  probeSandbox,
  resetFileHelper,
  sandboxAllowsFiles,
  sandboxStatus,
} from "../server/files/sandbox/index.ts";
import { buildBwrapArgs } from "../server/files/sandbox/linux.ts";
import { buildMacProfile, macosSandboxDriver } from "../server/files/sandbox/macos.ts";
import type { SandboxDriver, SpawnSpec } from "../server/files/sandbox/types.ts";
import { envName } from "../shared/brand.ts";

// The sandbox's test-only switches work only under NODE_ENV=test.
process.env.NODE_ENV = "test";

const WORKER = fileURLToPath(new URL("../server/files/worker.mjs", import.meta.url));
const blocked = { level: "blocked", engine: "none", detail: "not verified" } as const;

/** True when this process can start a Seatbelt-confined child (it cannot from inside another sandbox). */
const seatbeltUsable =
  process.platform === "darwin" && spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status === 0;

it("the Linux file filter covers asynchronous filesystem threads and executable creation", { skip: process.platform !== "linux" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-filter-"));
  try {
    // Apply the process-wide filter in a disposable child, independently of Bubblewrap.
    const filter = path.join(path.dirname(WORKER), "build/file-filter.node");
    const probe = spawnSync(process.execPath, ["-e", `
      const assert = require("node:assert/strict");
      const fs = require("node:fs");
      const { spawnSync } = require("node:child_process");
      (async () => {
        await fs.promises.writeFile("allowed.txt", "before", { mode: 0o600 });
        require(process.argv[1]);
        await fs.promises.writeFile("new.txt", "after", { mode: 0o600 });
        assert.equal(fs.readFileSync("new.txt", "utf8"), "after");
        await assert.rejects(fs.promises.chmod("allowed.txt", 0o700), { code: "EPERM" });
        const fd = fs.openSync("new.txt", "r");
        try { assert.throws(() => fs.fchmodSync(fd, 0o700), { code: "EPERM" }); }
        finally { fs.closeSync(fd); }
        assert.throws(() => fs.writeFileSync("executable", "", { mode: 0o755 }), { code: "EPERM" });
        const thread = new (require("node:worker_threads").Worker)("process.exit(0)", { eval: true });
        assert.deepEqual(await require("node:events").once(thread, "exit"), [0]);
        assert.equal(spawnSync(process.execPath, ["-v"]).error?.code, "EPERM");
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, filter], { cwd: dir, env: { ...process.env, LD_PRELOAD: filter }, encoding: "utf8", timeout: 10_000 });
    assert.equal(probe.status, 0, probe.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

type Reply = { ok: boolean; result?: Record<string, unknown>; error?: string };

/** Starts the file worker exactly as a driver's spawn spec says, and talks to it over its own framing. */
function startHelper(spec: SpawnSpec): { request: (op: string, args: object) => Promise<Reply>; stop: () => void } {
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (reply: Reply) => void>();
  let seq = 0;
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += String(d)));
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  const exited = new Promise<never>((_, reject) => child.on("exit", (code) => reject(new Error(`the helper exited (${code}): ${stderr.trim()}`))));
  exited.catch(() => undefined);
  attachJsonLineReader(child.stdout, (line) => {
    const message = JSON.parse(line) as { ready?: boolean; id: number } & Reply;
    if (message.ready) return markReady();
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  return {
    async request(op, args) {
      await Promise.race([ready, exited]);
      const id = ++seq;
      const reply = new Promise<Reply>((resolve) => pending.set(id, resolve));
      child.stdin.write(encodeJsonLine({ id, op, args }));
      return Promise.race([reply, exited]);
    },
    stop: () => void child.kill("SIGKILL"),
  };
}

after(() => {
  resetFileHelper();
  _setSandboxStatusForTest(blocked);
});

describe("cross-platform OS sandbox drivers", () => {
  it("generates deny-default macOS Seatbelt profile with case-insensitive APFS, .git, /var/tmp, and secret-file rules", () => {
    const profile = buildMacProfile(
      [
        { path: "/tmp/shared/nested-ro", mode: "read" },
        { path: "/tmp/shared", mode: "write" },
      ],
      "/app/server/files/worker.mjs",
      ["/Users/me/.ssh"],
      true,
    );

    assert.match(profile, /\(deny default\)/);
    assert.match(profile, /\(deny network\*\)/);
    assert.match(profile, /\(deny process-fork\)/);
    assert.match(profile, /\/private\/var\/tmp/);
    // Outermost writable grant appears before nested read-only grant so nested RO wins.
    const rwIdx = profile.indexOf('(allow file-read-data file-write* (subpath "/');
    const roIdx = profile.indexOf('nested-ro")');
    assert.ok(rwIdx > 0 && roIdx > rwIdx);
    // Case-insensitive deny for nested RO writes and denied trees on APFS.
    assert.match(profile, /\(deny file-write\* \(regex #".*\[nN\]\[eE\]\[sS\]\[tT\]\[eE\]\[dD\]-\[rR\]\[oO\]/);
    assert.match(profile, /\\\.\[gG\]\[iI\]\[tT\]/);
    assert.match(profile, /\[cC\]\[oO\]\[nN\]\[fF\]\[iI\]\[gG\]/);
    assert.match(profile, /\[eE\]\[nN\]\[vV\]/);
    assert.match(profile, /\[tT\]\[eE\]\[rR\]\[rR\]\[aA\]\[fF\]\[oO\]\[rR\]\[mM\]/);
    assert.match(profile, /\[aA\]\[wW\]\[sS\]/);
    assert.match(profile, /\[pP\]\[eE\]\[mM\]/);
  });

  it("generates Linux Bubblewrap argv isolating network, env, root fs, and nested RO grants", () => {
    const args = buildBwrapArgs(
      [
        { path: "/home/alice/work/locked", mode: "read" },
        { path: "/home/alice/work", mode: "write" },
      ],
      "/opt/unswitch/server/files/worker.mjs",
      '{"grants":[]}',
      {
        strict: true,
        denied: ["/home/alice/work/.env"],
        nodePath: "/usr/bin/node",
        unreadableSentinel: "/var/lib/unswitch/sandbox-deny",
        existingPaths: new Set(["/usr", "/lib", "/lib64", "/bin", "/etc/ld.so.cache", "/home/alice/work/.env"]),
      },
    );

    assert.ok(args.includes("--unshare-all"));
    assert.ok(args.includes("--die-with-parent"));
    assert.ok(args.includes("--new-session"));
    assert.ok(args.includes("--clearenv"));
    const preload = args.indexOf("LD_PRELOAD");
    assert.deepEqual(args.slice(preload - 4, preload + 2), [
      "--ro-bind", path.resolve("/opt/unswitch/server/files/build/file-filter.node"), "/file-filter.node", "--setenv", "LD_PRELOAD", "/file-filter.node",
    ]);
    const tmpfsIdx = args.indexOf("--tmpfs");
    assert.equal(args[tmpfsIdx + 1], "/");
    const commandIdx = args.indexOf("--");
    assert.deepEqual(args.slice(commandIdx - 2, commandIdx), ["--remount-ro", "/"]);

    // Outer write grant uses --bind, nested read-only uses --ro-bind after it.
    const bindIdx = args.indexOf("--bind");
    assert.ok(bindIdx > 0);
    assert.ok(args[bindIdx + 1].endsWith("/home/alice/work"));
    const lockedIdx = args.findIndex((v, i) => v === "--ro-bind" && args[i + 1]?.endsWith("/home/alice/work/locked"));
    assert.ok(lockedIdx > bindIdx, "nested read-only mount must follow outer writable bind");

    // Denied secret file inside grant is shadowed with the unreadable sentinel.
    const shadowIdx = args.findIndex((v, i) => v === "--ro-bind" && args[i + 1] === "/var/lib/unswitch/sandbox-deny");
    assert.ok(shadowIdx > 0);
  });

  it("hides every nested .git folder with a read-only tmpfs and fails closed on unrepresentable discovered profile paths", t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-nested-policy-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const child = path.join(root, "nested"), git = path.join(child, ".git");
    fs.mkdirSync(git, { recursive: true });
    fs.writeFileSync(path.join(git, "config"), "[core]");
    fs.writeFileSync(path.join(child, ".env"), "SECRET=1\n");
    const grants = [root, child].map(p => ({ path: p, mode: "write" as const }));
    const args = buildBwrapArgs(grants, WORKER, "{}", { strict: true, denied: [], unreadableSentinel: "/dev/null" });
    // Nested same-mode grant reuses the enclosing writable bind mount so Linux does not fail intra-tree renames with EXDEV.
    assert.ok(args.some((v, i) => v === "--bind" && args[i + 1] === root && args[i + 2] === root));
    assert.equal(args.some((v, i) => v === "--bind" && args[i + 1] === child && args[i + 2] === child), false);
    // `.git` is shadowed completely with a read-only tmpfs (blocking reads of objects/logs/config alike),
    // and no sub-mount is emitted inside the read-only tmpfs (avoiding EROFS in bwrap).
    const gitTmpfsIdx = args.findIndex((v, i) => v === "--tmpfs" && args[i + 1] === git && args[i + 2] === "--remount-ro" && args[i + 3] === git);
    assert.ok(gitTmpfsIdx > 0, "expected --tmpfs <git> --remount-ro <git>");
    assert.equal(args.some((v, i) => v === "--ro-bind" && args[i + 2] === path.join(git, "config")), false, "no sub-bind inside shadowed .git tmpfs");
    assert.ok(args.some((v, i) => v === "--ro-bind" && args[i + 1] === "/dev/null" && args[i + 2] === path.join(child, ".env")), ".env outside .git stays shadowed");
    if (process.platform !== "win32") {
      const bare = path.join(root, "old\nrepository");
      for (const dir of ["objects", "refs"]) fs.mkdirSync(path.join(bare, dir), { recursive: true });
      fs.writeFileSync(path.join(bare, "HEAD"), "ref: refs/heads/main");
      assert.throws(() => buildMacProfile(grants, WORKER, []), /inspected safely/i);
    }
  });

  it("enforces fail-closed policy when sandbox level is blocked", () => {
    _setSandboxStatusForTest({ level: "blocked", engine: "none", detail: "no sandbox" });
    assert.equal(sandboxAllowsFiles(), false);

    _setSandboxStatusForTest({ level: "os", engine: "macos-seatbelt", detail: "active" });
    assert.equal(sandboxAllowsFiles(), true);

    // Restore clean default.
    _setSandboxStatusForTest({ level: "blocked", engine: "none", detail: "not verified" });
  });
});

describe("macOS Seatbelt profile, run under sandbox-exec", { skip: seatbeltUsable ? false : "sandbox-exec is not usable here" }, () => {
  it("denies exactly the files paths.ts calls secret, and lets templates follow the folder they are in", async () => {
    const root = realTarget(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-seatbelt-")));
    const rw = path.join(root, "rw");
    const ro = path.join(rw, "nested-ro");
    const put = (rel: string, text = "x\n") => {
      fs.mkdirSync(path.dirname(path.join(rw, rel)), { recursive: true });
      fs.writeFileSync(path.join(rw, rel), text);
    };
    const names = [
      // Secret by the rules in paths.ts.
      ".env",
      ".env.local",
      "prod.env",
      "PROD.ENV",
      "app.env.local",
      "app.env.example",
      ".envrc", ".env-prod", ".env_dev", ".env~", ".envrc.local", "backup.pem.old", "client.key~",
      "credentials.csv", ".dev.vars", "device_sk", ".obsidian/plugins/gallery/data.json",
      ".vault-token",
      "service-account-prod.json",
      "service_account.json",
      "gcp-credentials-1.json",
      "client_secret_1.json",
      "id_rsa",
      "id_rsa.old",
      "id_ed25519_sk",
      "kubeconfig",
      "kubeconfig-prod",
      "prod.tfvars",
      "prod.tfvars.json",
      "host.keytab",
      "server.key",
      "terraform.tfstate.backup",
      ".npmrc",
      ".yarnrc.yml",
      "credentials.toml",
      ".cargo/credentials.toml",
      "app-firebase-adminsdk-ab1cd-0123456789.json",
      "App_Firebase_AdminSDK.json",
      ".aws/config",
      ".git/config",
      ".git/config.worktree",
      ".git/worktrees/feature/config.worktree",
      // Not secret.
      "firebase.json",
      "yarn.lock",
      ".cargo/config.toml",
      ".env.example",
      ".Env.Defaults",
      "id_rsa.pub", "device_sk.pub",
      "id_ed25519_sk.pub",
      "notes.md",
      "environment.md",
      "client.json",
      "my.envelope",
      "envrc.md",
    ];
    for (const name of names) put(name);
    put("nested-ro/.env.example");
    put(".git/.env.example");
    put(".aws/.env.example");
    put("closed/.env.example");
    put("proj/.git/HEAD");
    put("keys/prod.env");
    put("plain/a.md");

    const grants = [
      { path: rw, mode: "write" as const },
      { path: ro, mode: "read" as const },
    ];
    const denied = [...alwaysDenied(), path.join(rw, "closed")];
    const config = JSON.stringify({ grants, denied, probe: true });
    const helper = startHelper(macosSandboxDriver.spawnSpec(grants, WORKER, config, { strict: true, denied }));
    // `probe` and `probeWrite` skip the worker's own checks, so these answers are the operating system's alone.
    const reads = async (rel: string) => (await helper.request("probe", { path: path.join(rw, rel) })).result?.readable === true;
    const writes = async (rel: string) => (await helper.request("probeWrite", { path: path.join(rw, rel) })).result?.writable === true;
    try {
      for (const name of names) {
        assert.equal(await reads(name), !isSecretFile(path.join(rw, name)), `Seatbelt and paths.ts must agree on ${name}`);
      }
      assert.equal(await writes("prod.env"), false);
      assert.equal(await writes(".env.local"), false);
      assert.equal(await writes("kubeconfig-new"), false);

      // A template is writable in a folder shared for changes (the write the user approved used to fail here)...
      assert.equal(await writes(".env.example"), true);
      assert.equal(await writes(".env.sample"), true, "a new template can be created");
      assert.equal(await writes("id_rsa.pub"), true);
      const saved = await helper.request("write", { path: path.join(rw, ".env.example"), content: "PORT=8787\n" });
      assert.equal(saved.ok, false);
      assert.match(saved.error ?? "", /code sandbox/);
      // ...and nowhere else: its name does not reopen a read-only folder, a .git folder, a credential folder or a denied place.
      assert.equal(await reads("nested-ro/.env.example"), true);
      assert.equal(await writes("nested-ro/.env.example"), false);
      assert.equal(await writes(".git/.env.example"), false);
      assert.equal(await reads(".aws/.env.example"), false);
      assert.equal(await writes(".aws/.env.example"), false);
      assert.equal(await reads("closed/.env.example"), false);
      assert.equal(await writes("closed/.env.example"), false);
      assert.equal(await writes(path.join("..", ".env.example")), false, "a template outside every shared folder stays closed");

      // The worker's own checks hold under the sandbox too: look-alike names and whole folders.
      for (const name of [".\u017f\u017fh/x", "id_r\u017fa"]) {
        const res = await helper.request("write", { path: path.join(rw, name), content: "x" });
        assert.equal(res.ok, false, `${name} must be refused`);
        assert.match(res.error ?? "", /never opened/i);
      }
      const moveGit = await helper.request("rename", { from: path.join(rw, "proj"), to: path.join(rw, "proj-moved") });
      assert.equal(moveGit.ok, false);
      assert.match(moveGit.error ?? "", /empty folders/);
      const removeKeys = await helper.request("remove", { path: path.join(rw, "keys") });
      assert.equal(removeKeys.ok, false);
      assert.match(removeKeys.error ?? "", /empty folders/i);
      const moveRo = await helper.request("rename", { from: ro, to: path.join(rw, "ro-moved") });
      assert.equal(moveRo.ok, false);
      assert.equal(fs.existsSync(path.join(rw, "keys", "prod.env")), true);
      assert.equal((await helper.request("mkdir", { path: path.join(rw, "made v1.0") })).ok, true);
      assert.ok((await helper.request("remove", { path: path.join(rw, "plain", "a.md") })).ok);
      const moved = await helper.request("rename", { from: path.join(rw, "plain"), to: path.join(rw, "made v1.0", "plain") });
      assert.equal(moved.ok, true, moved.error ?? "");
      assert.ok((await helper.request("remove", { path: path.join(rw, "made v1.0", "plain") })).ok);
      const removed = await helper.request("remove", { path: path.join(rw, "made v1.0") });
      assert.equal(removed.ok, true, removed.error ?? "");
      assert.equal(fs.existsSync(path.join(rw, "made v1.0")), false);
    } finally {
      helper.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("says which profile is active: strict when it holds, standard when only the looser one does", async () => {
    const { startTestBroker } = await import("./helpers/broker-harness.ts");
    const broker = startTestBroker();
    try {
      const strict = await probeSandbox();
      assert.equal(strict.level, "os");
      assert.equal(strict.profile, "strict");
      assert.match(strict.detail, /strict profile/);
      assert.doesNotMatch(strict.detail, /standard profile/);

      // A file the strict profile is expected to close but does not: only the standard profile passes its self-test.
      const loose: SandboxDriver = { ...macosSandboxDriver, strictDeniedSample: "/System/Library/CoreServices/SystemVersion.plist" };
      const standard = await probeSandbox(loose);
      assert.equal(standard.level, "os");
      assert.equal(standard.profile, "standard");
      assert.match(standard.detail, /standard profile/);
      assert.match(standard.detail, /strict profile could not be used/);
      assert.match(standard.detail, /system folders/);
      assert.equal(sandboxStatus().detail, standard.detail, "this is the text the Settings screen shows");
    } finally {
      broker.close();
      resetFileHelper();
      _setSandboxStatusForTest(blocked);
    }
  });
});

describe("sandbox fail-closed edges", () => {
  const fake = (spawnSpec: SandboxDriver["spawnSpec"], available: SandboxDriver["available"] = () => ({ ok: true })): SandboxDriver => ({
    engine: "macos-seatbelt",
    label: "Fake sandbox",
    available,
    spawnSpec,
  });
  const nodeScript = (script: string): SpawnSpec => ({ command: process.execPath, args: ["-e", script], env: { PATH: process.env.PATH ?? "" } });

  it("honours the test-only switches only when NODE_ENV is test", async () => {
    const { startTestBroker } = await import("./helpers/broker-harness.ts");
    const broker = startTestBroker();
    const flag = envName("TEST_NO_OS_SANDBOX");
    const before = process.env[flag];
    try {
      process.env[flag] = "1";
      process.env.NODE_ENV = "production";
      assert.throws(() => _setSandboxStatusForTest({ level: "os", engine: "macos-seatbelt", detail: "forged" }), /NODE_ENV/);
      assert.throws(() => _setHelperReadyTimeoutForTest(1), /NODE_ENV/);
      const production = await probeSandbox(fake(() => nodeScript("")));
      assert.doesNotMatch(production.detail, /test flag/, "the override is ignored outside tests");
      assert.notEqual(production.engine === "macos-seatbelt" && /Fake sandbox/.test(production.detail), true, "a driver passed in is ignored outside tests");
      if (seatbeltUsable) assert.equal(production.level, "os");

      process.env.NODE_ENV = "test";
      const test = await probeSandbox();
      assert.equal(test.level, "blocked");
      assert.match(test.detail, /test flag/);
    } finally {
      process.env.NODE_ENV = "test";
      broker.close();
      if (before === undefined) delete process.env[flag];
      else process.env[flag] = before;
      resetFileHelper();
      _setSandboxStatusForTest(blocked);
    }
  });

  it("a driver that throws, a helper that sends null, and a helper that never starts all end as blocked, not as a crash", async () => {
    try {
      const throwing = await probeSandbox(
        fake(() => {
          throw new Error("driver exploded");
        }),
      );
      assert.equal(throwing.level, "blocked");
      assert.match(throwing.detail, /driver exploded/);
      assert.equal(sandboxAllowsFiles(), false);

      const unavailable = await probeSandbox(
        fake(
          () => nodeScript(""),
          () => {
            throw new Error("cannot look for the sandbox tool");
          },
        ),
      );
      assert.equal(unavailable.level, "blocked");
      assert.match(unavailable.detail, /cannot look for the sandbox tool/);

      // Valid JSON that is not a reply, before and after the ready line. Each request is then refused.
      const junk = `
        const out = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
        process.stdout.write('null\\n42\\n"text"\\n[]\\n');
        out({ ready: true });
        process.stdin.on("data", (d) => {
          for (const line of String(d).split("\\n").filter(Boolean)) {
            process.stdout.write("null\\n");
            out({ id: JSON.parse(line).id, ok: false, error: "refused by the fake helper" });
          }
        });`;
      const nulls = await probeSandbox(fake(() => nodeScript(junk)));
      assert.equal(nulls.level, "blocked");
      assert.match(nulls.detail, /refused by the fake helper/);

      _setHelperReadyTimeoutForTest(300);
      const started = Date.now();
      const silent = await probeSandbox(fake(() => nodeScript("setInterval(() => {}, 1000);")));
      assert.equal(silent.level, "blocked");
      assert.match(silent.detail, /did not start in time/);
      assert.ok(Date.now() - started < 5000, "a helper that never reports ready must not hold a request forever");
    } finally {
      _setHelperReadyTimeoutForTest(10_000);
      resetFileHelper();
      _setSandboxStatusForTest(blocked);
    }
  });

  it("DD2: FileHelperConnection handles ready, RPC, timeouts, exit stderr, and local probe delegation", async () => {
    const makeFakeChild = () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const kills = { count: 0 };
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        kill() {
          kills.count++;
          return true;
        },
        kills,
      });
      return child;
    };

    const c1 = new FileHelperConnection(2000);
    const ch1 = makeFakeChild();
    c1.attach(ch1);
    ch1.stdin.on("data", (d) => {
      for (const line of String(d).split("\n").filter(Boolean)) {
        const msg = JSON.parse(line) as { id: number; op: string };
        if (msg.op === "ping") ch1.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { pong: true } }) + "\n");
      }
    });
    ch1.stdout.write(JSON.stringify({ ready: true }) + "\n");
    assert.deepEqual(await c1.request("ping", {}, 1000), { pong: true });
    await assert.rejects(() => c1.request("hang", {}, 40), /took too long/);
    assert.equal(c1.dead, true);
    assert.ok(ch1.kills.count >= 1);

    const c2 = new FileHelperConnection(2000);
    const ch2 = makeFakeChild();
    c2.attach(ch2);
    ch2.stderr.write("fatal stderr line\n");
    ch2.emit("exit", 1);
    await assert.rejects(() => c2.ready, /fatal stderr line/);

    // Verify local-probe.ts delegates cleanly via FileHelperConnection
    const probe = await probeLocalFileSandbox(
      fake(() => nodeScript(`
        const out = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
        out({ ready: true });
        process.stdin.on("data", (d) => {
          for (const line of String(d).split("\\n").filter(Boolean)) {
            out({ id: JSON.parse(line).id, ok: true, result: { readable: false, writable: false } });
          }
        });
      `)),
      2000,
    );
    assert.equal(probe.driver, null);
    assert.equal(probe.status.level, "blocked");
  });
});
