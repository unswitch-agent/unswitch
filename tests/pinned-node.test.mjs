// An installed Unswitch runs on the official Node.js its release pins. These tests install and update real releases
// with stand-ins for the downloads, on computers with and without a Node.js of their own.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { installNode, NODE_PINS, packNode } from "./helpers/pinned-node.mjs";
import { signedCheckout, signManifest } from "./helpers/release-signing.mjs";

const PINNED = NODE_PINS.version;
const OLDER = "22.23.0";
const target = `${process.platform}-${process.arch}`;
const unix = { skip: process.platform === "win32", timeout: 180_000 };
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
const read = file => fs.readFileSync(file, "utf8");
const readOr = (file, fallback) => fs.existsSync(file) ? read(file) : fallback;

/** Writes down which Node.js npm runs on. That is the one native modules are installed for. */
const NPM = `[ -z "$FAIL_NPM" ] || exit 1
echo "$*" >> "$NPM_LOG"
mkdir -p node_modules
node -p process.versions.node > node_modules/installed-for`;

/** Every program of the system except Node.js, which some systems have there too. */
function programsWithoutNode(dir) {
  fs.mkdirSync(dir);
  for (const from of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    for (const name of fs.readdirSync(from)) {
      const link = path.join(dir, name);
      const taken = fs.lstatSync(link, { throwIfNoEntry: false });
      if (!taken && !/^(?:node|npm|npx|corepack)$/.test(name)) fs.symlinkSync(path.join(from, name), link);
    }
  }
  return dir;
}

function stub(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** A computer, a published release 0.2.0 and the ways to get it. Nothing here uses the network. */
function computer(t) {
  // The name has a space and a quote, which the paths in the `unswitch` command must survive.
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-node-"))), "it's a home");
  t.after(() => fs.rmSync(path.dirname(root), { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  const node = packNode(path.join(root, "nodejs.org"), process.platform, process.arch, { npm: NPM });
  const checkout = signedCheckout(root, node.pins);

  const app = path.join(root, "app");
  for (const [file, text] of Object.entries({
    "package.json": JSON.stringify({ name: "unswitch", version: "0.2.0", scripts: { build: "build", "build:guest": "build" } }),
    "package-lock.json": "{}",
    "cli/unswitch.mjs": "console.log(process.argv.slice(2).join(' '));",
    "packaging/toolchain-pins.json": JSON.stringify(node.pins),
  })) {
    fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    fs.writeFileSync(path.join(app, file), text);
  }
  for (const file of ["packaging/mac/install-icon.sh", "packaging/mac/bundle-lib.sh"]) {
    fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    fs.copyFileSync(file, path.join(app, file));
  }
  const guest = path.join(root, "guest");
  fs.mkdirSync(path.join(guest, target), { recursive: true });
  fs.writeFileSync(path.join(guest, target, "release.json"), "{}");

  const release = path.join(root, "release");
  fs.mkdirSync(release);
  const assets = Object.fromEntries([["app", app, "app-v0.2.0"], [`guest-${target}`, guest, `guest-${target}`]].map(([key, dir, name]) => {
    const file = `unswitch-${name}.tar.gz`;
    execFileSync("tar", ["-czf", path.join(release, file), "-C", dir, "."]);
    return [key, { file, sha256: createHash("sha256").update(fs.readFileSync(path.join(release, file))).digest("hex") }];
  }));
  const manifest = JSON.stringify({ repository: "unswitch-agent/unswitch", version: "0.2.0", tag: "v0.2.0", assets });
  fs.writeFileSync(path.join(release, "release-manifest.json"), manifest);
  fs.writeFileSync(path.join(release, "release-manifest.json.sig"), signManifest(manifest));
  fs.writeFileSync(path.join(release, "SHA256SUMS.txt"), Object.values(assets).map(a => `${a.sha256}  ${a.file}\n`).join(""));

  const install = path.join(root, "home/.local/lib/unswitch");
  const shim = path.join(root, "home/.local/bin/unswitch");
  const own = path.join(root, "own-bin");
  const log = name => path.join(root, name + ".log");
  const env = {
    PATH: programsWithoutNode(path.join(root, "system-bin")), HOME: path.join(root, "home"), TMPDIR: root,
    NPM_LOG: log("npm"), UNSWITCH_SYSTEM_APPS_DIR: path.join(root, "apps"), UNSWITCH_SKIP_AGENT_DESKTOP: "1",
    UNSWITCH_SKIP_GPU: "1", UNSWITCH_SKIP_SWIFTC: "1", UNSWITCH_DISABLE_LOCAL_SIGNING: "1",
  };
  fs.mkdirSync(env.UNSWITCH_SYSTEM_APPS_DIR);
  // The only download of the installer goes to nodejs.org. Everything else of the release is a local folder.
  fs.rmSync(path.join(env.PATH, "curl"), { force: true });
  stub(env.PATH, "curl", `for url; do :; done
while [ "$1" != --output ]; do shift; done
echo "$url" >> ${quote(log("downloads"))}
cp ${quote(node.archive)} "$2"`);

  const run = (command, args, extra) => {
    const result = spawnSync(command, args, { cwd: root, encoding: "utf8", env: { ...env, ...extra } });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  return {
    root, env, install, shim, app, own, checkout,
    archive: node.archive,
    url: node.url,
    downloads: () => readOr(log("downloads"), "").split("\n").filter(Boolean),
    npmCalls: () => readOr(log("npm"), "").split("\n").filter(Boolean),
    /** Gives this computer a supported Node.js of its own. Whatever starts it is written down. */
    ownNode(version = "24.24.0") {
      stub(own, "node", `echo "$*" >> ${quote(log("own-node"))}
case "$1" in --version) echo v${version} ;; *) exec ${quote(process.execPath)} "$@" ;; esac`);
      env.PATH = own + ":" + env.PATH;
      return path.join(own, "node");
    },
    ownNodeCalls: () => readOr(log("own-node"), ""),
    installer: (args = ["--release-base", release], extra) =>
      run("/bin/sh", [checkout.shell, "--no-install-deps", "--dir", install, ...args], extra),
    /** What `unswitch update` does, with the downloads served from here. */
    update(options = {}, extra) {
      const script = `
        import fs from "node:fs";
        import path from "node:path";
        const { performUpdate } = await import(${JSON.stringify(pathToFileURL(path.join(checkout.root, "cli/updater.mjs")).href)});
        await performUpdate({
          installRoot: ${JSON.stringify(install)}, shim: ${JSON.stringify(shim)}, currentVersion: "0.1.0",
          async fetchImpl(url) {
            const { origin, pathname } = new URL(url);
            if (origin !== "https://nodejs.org") return new Response(fs.readFileSync(path.join(${JSON.stringify(release)}, path.basename(pathname))));
            fs.appendFileSync(${JSON.stringify(log("downloads"))}, url + "\\n");
            return new Response(fs.readFileSync(${JSON.stringify(node.archive)}));
          },
          ...${JSON.stringify(options)},
        });`;
      return run(process.execPath, ["--input-type=module", "-e", script], extra);
    },
    /** What an earlier version left: started with `nodeBin` from the PATH, or with an older runtime/node. */
    earlier({ nodeBin, runtime } = {}) {
      fs.mkdirSync(path.join(install, "releases/0.1.0"), { recursive: true });
      fs.symlinkSync(path.join(install, "releases/0.1.0"), path.join(install, "current"));
      if (runtime) installNode(install, { version: runtime, npm: NPM });
      stub(path.dirname(shim), "unswitch", shimText(nodeBin ?? path.join(install, "runtime/node/bin/node"), install).split("\n").slice(1, -1).join("\n"));
      const resources = path.join(env.UNSWITCH_SYSTEM_APPS_DIR, "Unswitch.app/Contents/Resources");
      fs.mkdirSync(resources, { recursive: true });
      fs.writeFileSync(path.join(resources, "install-root.txt"), [install, nodeBin].filter(Boolean).join("\n") + "\n");
    },
  };
}

const shimText = (nodeBin, install) =>
  `#!/bin/sh\nexec ${quote(nodeBin)} --disable-sigusr1 ${quote(install + "/current/cli/unswitch.mjs")} "$@"\n`;
const nodeVersion = install => execFileSync(path.join(install, "runtime/node/bin/node"), ["-p", "process.versions.node"], { encoding: "utf8" }).trim();
const recordedNode = c => read(path.join(c.env.UNSWITCH_SYSTEM_APPS_DIR, "Unswitch.app/Contents/Resources/install-root.txt")).split("\n")[1];

/** The runtime, the native modules, the command and the Mac app must all mean the same Node.js. */
function assertRunsOnPinnedNode(c) {
  const nodeBin = path.join(c.install, "runtime/node/bin/node");
  assert.equal(nodeVersion(c.install), PINNED);
  assert.equal(read(path.join(c.install, "current/node_modules/installed-for")).trim(), PINNED);
  assert.equal(read(c.shim), shimText(nodeBin, c.install));
  assert.equal(execFileSync(c.shim, ["it", "works"], { encoding: "utf8", env: c.env }), "it works\n");
  if (process.platform === "darwin") assert.equal(recordedNode(c), nodeBin);
  assert.deepEqual(fs.readdirSync(path.join(c.install, "runtime")), ["node"], "nothing of the swap stays behind");
  assert.deepEqual(fs.readdirSync(path.join(c.install, "releases")).filter(name => /^\.|staging/.test(name)), []);
}

for (const own of [true, false]) {
  test(`a release brings its own Node.js to a computer ${own ? "that has a supported one" : "that has none"}`, unix, t => {
    const c = computer(t);
    if (own) c.ownNode();
    const first = c.installer();
    assert.equal(first.status, 0, first.output);
    assertRunsOnPinnedNode(c);
    assert.deepEqual(c.downloads(), [c.url]);

    const { ino } = fs.statSync(path.join(c.install, "runtime/node"));
    for (const again of [c.installer(), c.update({ force: true })]) {
      assert.equal(again.status, 0, again.output);
      assertRunsOnPinnedNode(c);
    }
    assert.equal(fs.statSync(path.join(c.install, "runtime/node")).ino, ino, "the right version stays where it is");
    assert.deepEqual(c.downloads(), [c.url], "and is not downloaded again");
    assert.equal(c.ownNodeCalls(), "", "the Node.js of the computer is never started");
  });
}

test("installs from a local folder and from source use the pinned Node.js too", unix, t => {
  for (const mode of ["--local-repo", "--from-source"]) {
    const c = computer(t);
    c.ownNode();
    const tools = { rustc: "echo rustc 1.95.0", zig: "echo 0.17.0" };
    for (const name of ["cargo", "rustc", "zig", "cpio", "lz4", "patch", "mke2fs", "debugfs", "cc", "c++", "cmake", "bwrap", "qemu-system-aarch64", "qemu-system-x86_64"]) {
      stub(c.own, name, tools[name] ?? "exit 0");
    }
    stub(c.own, "git", `[ "$1" = clone ] && cp -R ${quote(c.app)} "$3" && mkdir "$3/.git"`);
    const result = c.installer(mode === "--local-repo" ? [mode, c.app] : [mode]);
    assert.equal(result.status, 0, result.output);
    assertRunsOnPinnedNode(c);
    assert.equal(fs.realpathSync(path.join(c.install, "current")), path.join(c.install, mode === "--local-repo" ? "releases/0.2.0" : "src"));
    assert.ok(c.npmCalls().includes("run build:guest"), c.npmCalls().join("\n"));
    assert.equal(c.ownNodeCalls(), "");
  }
});

for (const [name, earlier] of [
  ["that ran on a Node.js from the PATH", c => ({ nodeBin: c.ownNode() })],
  ["with an older pinned Node.js", () => ({ runtime: OLDER })],
]) {
  test(`an installation ${name} moves to the pinned one`, unix, t => {
    for (const move of ["installer", "update"]) {
      const c = computer(t);
      c.earlier(earlier(c));
      const result = c[move]();
      assert.equal(result.status, 0, result.output);
      assertRunsOnPinnedNode(c);
      assert.deepEqual(c.downloads(), [c.url]);
    }
  });

  test(`an update that fails leaves an installation ${name} as it was`, unix, t => {
    for (const move of ["installer", "update"]) {
      const c = computer(t);
      const { runtime, nodeBin } = earlier(c);
      c.earlier({ runtime, nodeBin });
      const command = read(c.shim);
      const good = fs.readFileSync(c.archive);
      const failed = (result, message) => {
        assert.notEqual(result.status, 0);
        assert.match(result.output, message);
        assert.equal(read(c.shim), command);
        assert.equal(fs.realpathSync(path.join(c.install, "current")), path.join(c.install, "releases/0.1.0"));
        assert.deepEqual(fs.readdirSync(path.join(c.install, "releases")), ["0.1.0"]);
        if (runtime) assert.equal(nodeVersion(c.install), runtime);
        else assert.equal(fs.existsSync(path.join(c.install, "runtime/node")), false);
      };
      const run = extra => move === "installer" ? c.installer(undefined, extra) : c.update({}, extra);
      failed(run({ FAIL_NPM: "1" }), move === "installer" ? /Installing production Node modules/ : /Command failed: .*npm ci/);
      fs.appendFileSync(c.archive, "altered");
      failed(run(), /SHA-256 (?:mismatch|verification failed)/);
      fs.writeFileSync(c.archive, good);
      const metadata = path.join(c.install, "release.json");
      fs.mkdirSync(metadata);
      failed(run(), /release\.json/);
      fs.rmdirSync(metadata);
      const result = run();
      assert.equal(result.status, 0, result.output);
      assertRunsOnPinnedNode(c);
    }
  });
}

test("updating from source moves the installed checkout, and leaves a developer's own to its Node.js", unix, t => {
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  const c = computer(t);
  const repository = (from, to) => {
    git(from, "init", "-q", "-b", "main");
    git(from, "add", "-A");
    git(from, "commit", "-qm", "fixture");
    if (to) git(c.root, "clone", "-q", from, to);
  };
  const nodeBin = c.ownNode();
  stub(c.own, "npm", NPM);
  fs.symlinkSync(execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), path.join(c.own, "git"));

  // The updater runs from a clone somewhere else, and nothing is installed from source.
  const developer = c.checkout.root;
  const upstream = path.join(c.root, "upstream");
  fs.cpSync(developer, upstream, { recursive: true });
  repository(upstream);
  git(developer, "clone", "-q", "--bare", upstream, path.join(c.root, "bare"));
  git(developer, "clone", "-q", "--no-checkout", path.join(c.root, "bare"), path.join(c.root, "clone"));
  fs.renameSync(path.join(c.root, "clone/.git"), path.join(developer, ".git"));
  const own = c.update({ fromSource: true, skipIconRefresh: true, nodeBin });
  assert.equal(own.status, 0, own.output);
  assert.deepEqual(c.npmCalls(), ["ci", "run build:guest", "run build"]);
  assert.equal(read(path.join(developer, "node_modules/installed-for")).trim(), process.versions.node);
  assert.deepEqual(c.downloads(), []);
  assert.equal(fs.existsSync(path.join(c.install, "runtime")), false);

  c.earlier({ nodeBin });
  repository(c.app, path.join(c.install, "src"));
  fs.unlinkSync(path.join(c.install, "current"));
  fs.symlinkSync(path.join(c.install, "src"), path.join(c.install, "current"));
  const installed = c.update({ fromSource: true, nodeBin });
  assert.equal(installed.status, 0, installed.output);
  assertRunsOnPinnedNode(c);
  assert.deepEqual(c.downloads(), [c.url]);
});

test("the unswitch command of something else is left alone", unix, t => {
  const c = computer(t);
  const nodeBin = c.ownNode();
  const elsewhere = path.join(c.root, "elsewhere");
  fs.mkdirSync(elsewhere);
  c.earlier({ nodeBin });
  for (const text of [shimText(nodeBin, elsewhere), "#!/bin/sh\necho mine\n"]) {
    fs.writeFileSync(c.shim, text, { mode: 0o755 });
    const result = c.update({ force: true });
    assert.equal(result.status, 0, result.output);
    assert.equal(read(c.shim), text);
  }
});

test("refreshing the Mac app keeps the Node.js it runs on when the PATH does not lead there", { skip: process.platform !== "darwin" }, t => {
  // Unswitch up to v0.1.28 updates without runtime/node. It runs this script from the new release, and when it was
  // started from the app's menu its PATH is only the system's.
  const c = computer(t);
  const nodeBin = c.ownNode();
  c.earlier({ nodeBin });
  const refresh = () => execFileSync("/bin/bash", [path.join(c.app, "packaging/mac/install-icon.sh"), c.install], {
    env: { ...c.env, PATH: path.join(c.root, "system-bin") }, stdio: "pipe",
  });
  fs.rmSync(path.join(c.install, "current"));
  fs.symlinkSync(c.app, path.join(c.install, "current"));
  refresh();
  assert.equal(recordedNode(c), nodeBin);
  installNode(c.install);
  refresh();
  assert.equal(recordedNode(c), path.join(c.install, "runtime/node/bin/node"));
});
