// Uninstalling and stopping with the real command line, in a home folder of its own with two installations, other people's
// files next to them, and processes that only look like Unswitch.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { stopRuntime } from "../cli/activate-install.mjs";
import { MADE_HERE } from "../shared/file-menus.mjs";

const REPO = process.cwd();
const RECORDED = pathToFileURL(path.join(REPO, "tests/helpers/recorded-programs.mjs")).href;

describe("removing and stopping an installation", { skip: process.platform === "win32" }, () => {
  let top, home, apps, data, started;
  beforeEach(() => {
    top = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "unswitch-own-"));
    [home, apps, data] = ["home", "apps", "data"].map(name => path.join(top, name));
    for (const dir of [home, apps]) fs.mkdirSync(dir);
    put(path.join(data, "state.json"), "the person's chats");
    started = [];
  });
  afterEach(async () => {
    for (const child of started) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    fs.rmSync(top, { recursive: true, force: true });
  });

  const put = (file, text, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  };
  const gone = file => !fs.lstatSync(file, { throwIfNoEntry: false });
  const shim = () => path.join(home, ".local/bin/unswitch");
  const point = root => put(shim(), `#!/bin/sh\nexec '${process.execPath}' --disable-sigusr1 '${root}/current/cli/unswitch.mjs' "$@"\n`, 0o755);

  /** What install.sh and an update leave behind, with the command line of this checkout. */
  function install(root, { boot = "setInterval(() => {}, 1000);" } = {}) {
    const release = path.join(root, "releases/0.3.0");
    for (const dir of ["cli", "shared"]) fs.cpSync(path.join(REPO, dir), path.join(release, dir), { recursive: true });
    for (const file of ["server/guest/verify-qemu.mjs", "server/guest/build-inputs.mjs"]) put(path.join(release, file), fs.readFileSync(path.join(REPO, file)));
    put(path.join(release, "package.json"), JSON.stringify({ name: "unswitch", version: "0.3.0" }));
    put(path.join(release, "server/boot.mjs"), boot);
    for (const old of ["0.2.9", "0.2.9.r1798689828814.79434", ".download-aB3dE9", "0.3.0.staging.Xy12Zz"]) put(path.join(root, "releases", old, "package.json"), "{}");
    for (const part of ["node/bin/node", "qemu/qemu-system", ".node.backup.41/bin/node", ".qemu-staged.42/qemu-system"]) put(path.join(root, "runtime", part), "");
    for (const file of ["release.json", "agent-desktop.version", "launcher-prefs.json", ".release.43", "launcher-prefs.json.tmp.44.1798689828814"]) put(path.join(root, file), "{}");
    fs.symlinkSync(release, path.join(root, "current"));
    fs.symlinkSync(release, path.join(root, ".current.tmp.45"));
    return root;
  }
  function macApp(folder, root) {
    const app = path.join(folder, "Unswitch.app");
    put(path.join(app, "Contents/MacOS/Unswitch"), "");
    if (root) put(path.join(app, "Contents/Resources/install-root.txt"), `${root}\n${process.execPath}\n`);
    return app;
  }

  /** Runs the command of one installation the way a new terminal does, which knows nothing about where it was installed. */
  function unswitch(root, args, { env = {}, platform = process.platform } = {}) {
    const programs = path.join(top, "programs.txt");
    fs.rmSync(programs, { force: true });
    const done = spawnSync(process.execPath, ["--import", RECORDED, path.join(root, "current/cli/unswitch.mjs"), ...args], {
      encoding: "utf8", timeout: 60_000, cwd: top,
      env: { HOME: home, PATH: "/usr/bin:/bin", UNSWITCH_DATA_DIR: data, UNSWITCH_SYSTEM_APPS_DIR: apps, TEST_PROGRAMS: programs, TEST_PLATFORM: platform, ...env },
    });
    return { status: done.status, said: done.stdout + done.stderr, ran: fs.existsSync(programs) ? fs.readFileSync(programs, "utf8").trim().split("\n") : [] };
  }
  const everything = (dir = top, at = "") => fs.readdirSync(path.join(dir, at), { withFileTypes: true }).flatMap(entry => {
    const name = path.join(at, entry.name);
    return entry.isDirectory() ? [`${name}/`, ...everything(dir, name)] : entry.name === "programs.txt" ? [] : [name];
  }).sort();

  it("removes its own files wherever it is, and nothing else", () => {
    const mine = install(path.join(top, "tools")), other = install(path.join(home, ".local/lib/unswitch"));
    point(mine);
    const app = macApp(apps, mine), own = ["notes.txt", "releases/holiday/photo.jpg", "runtime/python/bin/python", "src/thesis/chapter.tex", "node_modules/a.js"];
    for (const file of own) put(path.join(mine, file), "the person's");
    const before = everything(other);

    const { status, said, ran } = unswitch(mine, ["uninstall"], { platform: "darwin" });
    assert.equal(status, 0, said);
    assert.deepEqual(everything(mine).filter(name => !name.endsWith("/")), [...own].sort());
    assert.deepEqual(everything(other), before, "the other installation stays");
    assert.equal(fs.readFileSync(path.join(data, "state.json"), "utf8"), "the person's chats");
    assert.ok(gone(shim()) && gone(app));
    assert.deepEqual(ran, ["/usr/bin/tccutil reset All com.unswitch.app"]);
    assert.ok(said.includes(mine), "says where something was left");
  });

  it("takes its folder along when nothing else is in it, also one from source", () => {
    const mine = install(path.join(home, ".local/lib/unswitch"));
    point(mine);
    fs.cpSync(path.join(mine, "releases/0.3.0"), path.join(mine, "src"), { recursive: true });
    fs.unlinkSync(path.join(mine, "current"));
    fs.symlinkSync(path.join(mine, "src"), path.join(mine, "current"));
    const { status, said } = unswitch(mine, ["uninstall"]);
    assert.equal(status, 0, said);
    assert.ok(gone(mine) && gone(shim()));
    assert.ok(!gone(path.dirname(mine)));
  });

  it("leaves the command, the app and its permissions to the installation they belong to", () => {
    const mine = install(path.join(top, "tools")), other = install(path.join(home, ".local/lib/unswitch"));
    point(other);
    const app = macApp(apps, other), own = macApp(path.join(home, "Applications"), mine);
    const { status, said, ran } = unswitch(mine, ["uninstall"], { platform: "darwin" });
    assert.equal(status, 0, said);
    assert.ok(gone(mine) && gone(own));
    assert.ok(!gone(shim()) && !gone(app));
    assert.deepEqual(ran, [], "both apps share one entry in the privacy settings");
  });

  it("keeps an app that was not made by an installation", () => {
    const mine = install(path.join(top, "tools")), app = macApp(apps);
    point(mine);
    assert.equal(unswitch(mine, ["icon", "remove"], { platform: "darwin" }).status, 0);
    const { status, ran } = unswitch(mine, ["uninstall"], { platform: "darwin" });
    assert.equal(status, 0);
    assert.ok(!gone(app) && gone(mine));
    assert.deepEqual(ran, []);
  });

  it("on Linux takes away only entries that start this installation", () => {
    const mine = install(path.join(top, "tools")), other = install(path.join(home, ".local/lib/unswitch"));
    const share = path.join(home, ".local/share"), desktop = path.join(share, "applications/unswitch.desktop"), icon = path.join(share, "icons/hicolor/256x256/apps/unswitch.png");
    const menu = path.join(share, "kio/servicemenus/unswitch.desktop"), extension = path.join(share, "nautilus-python/extensions/unswitch.py");
    const autostart = path.join(home, ".config/autostart/unswitch.desktop");
    const fill = () => {
      put(desktop, `[Desktop Entry]\nExec="${shim()}" open\n`);
      put(icon, "png");
      put(menu, `# ${MADE_HERE}\n`);
      put(extension, "# my own extension\n");
      put(autostart, `[Desktop Entry]\nExec="${shim()}" start --background --foreground\n`);
    };
    point(other);
    fill();
    const kept = everything(home);
    assert.equal(unswitch(mine, ["uninstall"], { platform: "linux" }).status, 0);
    assert.deepEqual(everything(home), kept);

    install(mine);
    point(mine);
    const { status, said } = unswitch(mine, ["uninstall"], { platform: "linux" });
    assert.equal(status, 0, said);
    for (const file of [desktop, icon, menu, autostart, shim()]) assert.ok(gone(file), file);
    assert.equal(fs.readFileSync(extension, "utf8"), "# my own extension\n");

    install(mine);
    point(mine);
    put(desktop, "[Desktop Entry]\nExec=/usr/bin/my-own-script\n");
    assert.equal(unswitch(mine, ["uninstall"], { platform: "linux" }).status, 0);
    assert.ok(!gone(desktop), "an entry of the person's own");
  });

  it("refuses before anything has changed", () => {
    const mine = install(path.join(top, "tools")), other = install(path.join(home, ".local/lib/unswitch"));
    point(mine);
    macApp(apps, mine);
    const refused = (why, options) => {
      const before = everything(), { status, said, ran } = unswitch(mine, ["uninstall"], { platform: "darwin", ...options });
      assert.equal(status, 1, said);
      assert.match(said, why);
      assert.deepEqual(everything(), before);
      assert.deepEqual(ran, []);
    };
    refused(/another installation/i, { env: { UNSWITCH_HOME: other } });
    refused(/overlap/i, { env: { UNSWITCH_DATA_DIR: path.join(mine, "data") } });
    refused(/overlap/i, { env: { UNSWITCH_DATA_DIR: top } });
    put(path.join(mine, "broker-private/key"), "");
    refused(/private/i);
    fs.rmSync(path.join(mine, "broker-private"), { recursive: true });
    fs.renameSync(path.join(mine, "runtime"), path.join(top, "elsewhere"));
    fs.symlinkSync(path.join(top, "elsewhere"), path.join(mine, "runtime"));
    refused(/linked/i);
    // The same folder by another name is no conflict.
    fs.unlinkSync(path.join(mine, "runtime"));
    fs.symlinkSync(mine, path.join(top, "alias"));
    const { status, said } = unswitch(mine, ["uninstall"], { platform: "darwin", env: { UNSWITCH_HOME: path.join(top, "alias") } });
    assert.equal(status, 0, said);
    assert.ok(!gone(path.join(other, "release.json")));
  });

  describe("without a control socket", () => {
    const record = () => path.join(data, "broker-private/runtime-port");
    const alive = child => child.exitCode === null && child.signalCode === null;
    /** A process, and a record that names it as the running Unswitch. It tells when it is ready for a signal. */
    async function run(args, cwd, { detached = true } = {}) {
      const child = spawn(process.execPath, args, { cwd, detached, stdio: ["ignore", "pipe", "ignore"], env: { HOME: home } });
      started.push(child);
      await once(child.stdout, "data");
      put(record(), `19999 ${child.pid}\n`, 0o600);
      fs.chmodSync(path.dirname(record()), 0o700);
      return child;
    }
    const boot = (root, options) => run(["--disable-sigusr1", "server/boot.mjs"], path.join(root, "releases/0.3.0"), options);
    const READY = "console.log('ready'); setInterval(() => {}, 1000);";

    it("stops the running Unswitch and says so once it has ended", async () => {
      const mine = install(path.join(top, "tools"), { boot: `process.on("SIGTERM", () => setTimeout(() => process.exit(), 700)); ${READY}` });
      put(path.join(data, "broker-private/launcher.sock"), "left over");
      const child = await boot(mine), ended = once(child, "exit");
      const { status, said } = unswitch(mine, ["stop"]);
      assert.equal(status, 0, said);
      assert.match(said, /stopped/i);
      assert.deepEqual(await ended, [0, null]);
      assert.ok(gone(record()));
      assert.match(unswitch(mine, ["stop"]).said, /not running/);
    });

    it("leaves a program alone that got the number of an earlier Unswitch", async () => {
      const mine = install(path.join(top, "tools"));
      const child = await run(["-e", READY, "unswitch"], path.join(mine, "releases/0.3.0"));
      const { status, said } = unswitch(mine, ["stop"]);
      assert.equal(status, 0, said);
      assert.match(said, /not running/);
      assert.ok(alive(child));
      assert.ok(gone(record()), "a record of something that ended long ago");
    });

    it("goes no further when it cannot tell what runs", async () => {
      const mine = install(path.join(top, "tools"), { boot: READY });
      point(mine);
      const child = await boot(mine);
      for (const command of ["stop", "restart", "uninstall"]) {
        const before = everything(), { status, said, ran } = unswitch(mine, [command], { env: { TEST_BROKEN_PS: "1" } });
        assert.equal(status, 1, said);
        assert.deepEqual(everything(), before, "the record stays too");
        assert.deepEqual(ran, []);
        assert.ok(alive(child));
      }
      const helper = await boot(mine, { detached: false });
      assert.match(unswitch(mine, ["stop"]).said, /Could not verify/);
      assert.ok(alive(helper), "not the process that leads the others");
    });

    it("does not call it stopped while it still runs", async () => {
      const mine = install(path.join(top, "tools"), { boot: `process.on("SIGTERM", () => {}); ${READY}` });
      const child = await boot(mine);
      await assert.rejects(stopRuntime(mine, mine, data, { timeout: 300 }), /still stopping/);
      assert.ok(alive(child) && !gone(record()));
    });

    it("asks the Mac app to quit, but only an app of this installation", { skip: process.platform !== "darwin" }, async () => {
      const mine = install(path.join(top, "tools"), { boot: READY }), other = install(path.join(top, "tools-2"));
      const signals = path.join(top, "signals.txt"), app = macApp(apps, other);
      // Like the real one: it starts the runtime, and takes it along when it is asked to quit.
      const launcher = spawn(process.execPath, ["-e", `
        const child = require("node:child_process").spawn(process.execPath, ["--disable-sigusr1", "server/boot.mjs"], { cwd: ${JSON.stringify(path.join(mine, "releases/0.3.0"))}, detached: true, stdio: ["ignore", "pipe", "ignore"] });
        child.stdout.once("data", () => console.log(child.pid));
        process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(signals)}, "asked"); child.once("exit", () => process.exit()); child.kill(); });
      `], { argv0: path.join(app, "Contents/MacOS/Unswitch"), stdio: ["ignore", "pipe", "ignore"], env: { HOME: home } });
      started.push(launcher);
      const [pid] = await once(launcher.stdout, "data");
      put(record(), `19999 ${String(pid).trim()}\n`, 0o600);
      fs.chmodSync(path.dirname(record()), 0o700);
      const refused = unswitch(mine, ["stop"]);
      assert.equal(refused.status, 1);
      assert.match(refused.said, /app of another installation/);
      assert.ok(alive(launcher) && gone(signals));
      macApp(apps, mine);
      const { status, said } = unswitch(mine, ["stop"]);
      assert.equal(status, 0, said);
      assert.ok(!gone(signals) && gone(record()));
    });

    it("does not stop another installation, and can still be removed next to it", async () => {
      const mine = install(path.join(top, "tools")), other = install(path.join(top, "tools-2"), { boot: READY });
      point(mine);
      const child = await boot(other);
      const { status, said } = unswitch(mine, ["stop"]);
      assert.equal(status, 1);
      assert.ok(said.includes(other), "says where it runs");
      assert.equal(unswitch(mine, ["uninstall"]).status, 0);
      assert.ok(alive(child) && gone(mine) && !gone(record()));
    });
  });
});
