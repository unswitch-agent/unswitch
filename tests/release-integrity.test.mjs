import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertSeparateInstall, requireStorageReader, updateSourceCheckout, publishRelease, pruneReleases, releaseAssets } from "../cli/release-install.mjs";
import { signedCheckout, signManifest } from "./helpers/release-signing.mjs";
import { requirePublicInstallers, syncInstallers } from "../scripts/sync-installers.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

function isolateStorageEnv(t) {
  const emptyHome = fixture(t);
  const keys = ["HOME", "XDG_DATA_HOME", "LOCALAPPDATA", "APPDATA"];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) process.env[k] = emptyHome;
  t.after(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

const file = "unswitch-app-v0.2.0.tar.gz";
const manifest = sha256 => ({
  repository: "unswitch-agent/unswitch",
  version: "0.2.0",
  tag: "v0.2.0",
  assets: { app: { file, sha256 } },
});

test("standalone helpers match the CLI and PowerShell sources", () => {
  syncInstallers(true);
  if (process.platform !== "win32") execFileSync("sh", ["-n", "install.sh"]);
  const installer = fs.readFileSync("install.ps1", "utf8");
  assert.match(installer, /VerifyData[\s\S]*UTF8.GetString[\s\S]*ConvertFrom-Json/);
  assert.match(installer, /verify-bundle\.mjs \/opt\/unswitch\/guest \|\| \{[\s\S]*mv "\$stage" "\$publish"/);
  const wrapper = fs.readFileSync("packaging/windows/unswitch.ps1", "utf8");
  assert.match(wrapper, /Get-ReleaseMetadata [\s\S]*Assert-Sha256 \$installer \$meta.Manifest.installers.'install.ps1'[\s\S]*Unswitch storage compatibility check v2[\s\S]*& \$installer -Version \$tag/);
  assert.match(installer, /^# Unswitch storage compatibility check v2$/m);
  for (const script of [wrapper, installer, fs.readFileSync("install.sh", "utf8")]) {
    assert.doesNotMatch(script, /\bgh\b|GH_TOKEN|GITHUB_TOKEN/);
  }
});

test("generated Unix bootstrap runs without a checkout and refuses unsigned and altered manifests", { skip: process.platform === "win32" }, t => {
  const root = fixture(t);
  const source = fs.readFileSync(signedCheckout(root).shell, "utf8");
  const embedded = source.slice(source.indexOf("RELEASE_HELPER="), source.indexOf("verify_qemu_staged()"));
  const env = { SCRATCH: root, PATH: root + ":/usr/bin:/bin" };
  execFileSync("sh", ["-s"], { input: embedded, env });

  const helper = path.join(root, "release-install.mjs");
  const manifestFile = path.join(root, "release-manifest.json");
  const sums = path.join(root, "SHA256SUMS.txt");
  const assets = path.join(root, "assets");
  const digest = "b".repeat(64);
  const doc = manifest(digest);
  const guest = "unswitch-guest-linux-x64.tar.gz";
  doc.assets["guest-linux-x64"] = { file: guest, sha256: digest };
  fs.writeFileSync(manifestFile, JSON.stringify(doc));
  fs.writeFileSync(sums, [file, guest].map(name => digest + "  " + name).join("\n"));
  const run = () => execFileSync(process.execPath, [helper, "verify", manifestFile, sums, "v0.2.0", "linux", "x64", assets],
    { env, encoding: "utf8", stdio: "pipe" });
  assert.throws(run, /ENOENT/);
  assert.equal(fs.existsSync(assets), false);
  fs.writeFileSync(manifestFile + ".sig", signManifest(JSON.stringify(doc)));
  fs.appendFileSync(manifestFile, " ");
  assert.throws(run, /Invalid Unswitch release manifest signature/);
  assert.equal(fs.existsSync(assets), false);
  fs.writeFileSync(manifestFile, JSON.stringify(doc));
  assert.equal(run().trim(), "0.2.0");
  assert.equal(fs.readFileSync(assets, "utf8"), "app\t" + file + "\t" + digest + "\nguest-linux-x64\t" + guest + "\t" + digest + "\n");
});

test("release signatures bind the exact bytes, repository, version, filenames and digests", async t => {
  const { verifyReleaseManifest } = await signedCheckout(fixture(t)).verifier();
  const digest = "a".repeat(64);
  const doc = manifest(digest);
  const bytes = Buffer.from(JSON.stringify(doc, null, 2) + "\n");
  const signature = signManifest(bytes);
  const sums = digest + "  " + file;
  const verified = verifyReleaseManifest(bytes, signature, "v0.2.0");
  const select = text => releaseAssets(verified, text, "linux", "x64", true);
  assert.deepEqual(select(sums), [{ key: "app", file, sha256: digest }]);
  assert.throws(() => verifyReleaseManifest(bytes, signature, "v0.1.0"), /requested tag/);
  assert.throws(() => verifyReleaseManifest(bytes.subarray(0, -1), signature), /signature/);
  assert.throws(() => verifyReleaseManifest(bytes, Buffer.alloc(384)), /signature/);
  assert.throws(() => select(sums.replace(digest, "b".repeat(64))), /checksum/);
  assert.throws(() => select(""), /checksum/);
  const verify = () => {
    const data = Buffer.from(JSON.stringify(doc));
    return verifyReleaseManifest(data, signManifest(data));
  };
  doc.assets.app.file = "different.tar.gz";
  assert.throws(() => releaseAssets(verify(), sums, "linux", "x64", true), /filename/);
  doc.tag = "v0.1.0";
  assert.throws(verify, /requested tag/);
  doc.repository = "example/other";
  assert.throws(verify, /repository/);
});

test("checking for updates verifies the signature before trusting availability or URLs", async t => {
  isolateStorageEnv(t);
  const { checkForUpdate, performUpdate } = await signedCheckout(fixture(t)).updater();
  const bytes = JSON.stringify({ ...manifest("b".repeat(64)), releaseUrl: "https://example.test/" });
  let signature = signManifest(bytes);
  const options = {
    currentVersion: "0.3.0",
    fetchImpl: url => new Response(url.endsWith(".sig") ? signature : bytes),
  };
  const check = await checkForUpdate(options);
  assert.equal(check.updateAvailable, false);
  assert.equal(check.releaseUrl, "https://github.com/unswitch-agent/unswitch/releases/tag/v0.2.0");
  await assert.rejects(performUpdate({ ...options, installRoot: fixture(t), force: true }), /downgrade/);
  signature = signManifest(bytes + " ");
  await assert.rejects(checkForUpdate(options), /signature/);
});

test("unverified manifests and incompatible managed guests stop updates before publication", async t => {
  const root = fixture(t);
  isolateStorageEnv(t);
  const src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "server/guest"), { recursive: true });
  fs.mkdirSync(path.join(src, "packaging"));
  const minimums = { [process.versions.node.split(".")[0]]: process.versions.node };
  fs.writeFileSync(path.join(src, "packaging/toolchain-pins.json"), JSON.stringify({ node: { minimums } }));
  fs.writeFileSync(path.join(src, "server/guest/verify-bundle.mjs"), 'if (process.argv[2] === "/opt/unswitch/guest") process.exit(1);');
  const archive = execFileSync("tar", ["-czf", "-", "-C", src, "."]);
  const digest = createHash("sha256").update(archive).digest("hex");
  const { performUpdate } = await signedCheckout(root).updater();
  const bytes = JSON.stringify(manifest(digest));
  let trusted = false;
  let obsoleteNode = true;
  let downloaded = false;
  let stopped = false;
  t.mock.method(childProcess, "execFileSync", (cmd, args, options) => {
    if (obsoleteNode && args[0] === "--version") return "v0.0.0";
    assert.notEqual(cmd, "gh");
    return execFileSync(cmd, args, options);
  });
  const options = {
    installRoot: root,
    version: "0.2.0",
    platform: "linux", arch: "x64", managedWsl: true, skipNpmInstall: true, skipIconRefresh: true,
    fetchImpl(url) {
      if (String(url).endsWith("/release-manifest.json")) return new Response(bytes);
      if (String(url).endsWith("/release-manifest.json.sig")) return new Response(trusted ? signManifest(bytes) : Buffer.alloc(0));
      if (String(url).endsWith("/SHA256SUMS.txt")) return new Response(digest + "  " + file);
      assert.ok(String(url).endsWith("/" + file));
      downloaded = true;
      return new Response(archive);
    },
    onBeforePublish() { stopped = true; },
  };
  await assert.rejects(performUpdate(options), /manifest signature/);
  assert.equal(downloaded, false);
  trusted = true;
  await assert.rejects(performUpdate(options), /verified installer to upgrade the runtime/);
  obsoleteNode = false;
  await assert.rejects(performUpdate(options), /WSL guest is incompatible/);
  assert.equal(downloaded, true);
  assert.equal(stopped, false);
  assert.deepEqual(fs.readdirSync(path.join(root, "releases")), []);
  assert.equal(fs.existsSync(path.join(root, "current")), false);
});

const powershell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const hasPowerShell = process.platform === "win32" ||
  childProcess.spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;

test("unreleased installer edits keep the published download valid and cannot be exported as the same release", t => {
  const root = fixture(t);
  signedCheckout(root);
  const cwd = path.join(root, "checkout");
  const read = name => fs.readFileSync(path.join(cwd, name), "utf8");
  const write = (name, data) => fs.writeFileSync(path.join(cwd, name), data);
  const sync = (...args) => execFileSync(process.execPath, ["scripts/sync-installers.mjs", ...args], {
    cwd, stdio: "pipe", env: { ...process.env, GITHUB_REF: "refs/heads/fixture" },
  });
  const manifest = "packaging/installer-pins.json";
  const { source } = JSON.parse(read(manifest));
  const pkg = JSON.parse(read("package.json"));
  write(manifest, JSON.stringify({ published: { version: pkg.version, ...source }, source }, null, 2) + "\n");
  const original = read("README.md");
  const updated = read("install.ps1") + "\n# fixture change\n";
  write("install.ps1", updated);
  assert.throws(() => sync("--check"), /installer-pins.json is out of sync/);
  sync();
  sync("--check");
  assert.equal(read("README.md"), original);
  const changedHash = createHash("sha256").update(updated).digest("hex");
  assert.equal(JSON.parse(read(manifest)).source["install.ps1"], changedHash);
  fs.mkdirSync(path.join(root, "public"));
  assert.throws(() => sync("--website", root), /differs from the published installer/);
  assert.deepEqual(fs.readdirSync(path.join(root, "public")), []);
  assert.throws(() => execFileSync(process.execPath, ["scripts/sync-installers.mjs", "--check"], {
    cwd, stdio: "pipe", env: { ...process.env, GITHUB_REF: "refs/tags/v" + pkg.version },
  }), /differs from the published installer/);
  write("package.json", JSON.stringify({ ...pkg, version: "9.0.0" }));
  sync();
  assert.ok(read("README.md").includes("$expectedPs1 = '" + changedHash + "'"));
  sync("--check");
});

test("a README may name a release only once both of its pinned installers are public", async () => {
  const names = ["install.sh", "install.ps1"];
  const before = names.concat("README.md", "packaging/installer-pins.json").map(name => fs.readFileSync(name, "utf8"));
  const bytes = { "install.sh": "unix installer", "install.ps1": "windows installer" };
  const pins = {
    version: "9.0.0",
    downloads: Object.fromEntries(names.map(name => [name, createHash("sha256").update(bytes[name]).digest("hex")])),
  };
  const base = "https://github.com/unswitch-agent/unswitch/releases/download/v9.0.0/";
  const serve = files => {
    const asked = [];
    const run = requirePublicInstallers(pins, async url => {
      assert.ok(url.startsWith(base), url);
      const name = url.slice(base.length);
      asked.push(name);
      return files[name] === undefined ? new Response("Not Found", { status: 404 }) : new Response(files[name]);
    });
    return run.then(() => asked);
  };
  assert.deepEqual(await serve(bytes), names);
  await assert.rejects(serve({}), /install\.sh returned 404\. Publish v9\.0\.0 before/);
  await assert.rejects(serve({ ...bytes, "install.ps1": undefined }), /install\.ps1 returned 404/);
  await assert.rejects(serve({ ...bytes, "install.ps1": "altered" }), /public install\.ps1 for v9\.0\.0 does not match/);

  // The pins it compares are the ones in the README, and a comparison never rewrites them.
  const current = syncInstallers(true);
  const readme = fs.readFileSync("README.md", "utf8");
  assert.ok(readme.includes("tag=v" + current.version));
  for (const name of names) assert.ok(readme.includes(current.downloads[name]), name);
  assert.deepEqual(names.concat("README.md", "packaging/installer-pins.json").map(name => fs.readFileSync(name, "utf8")), before);
});

test("website commands verify the pinned installer before starting it", t => {
  const root = fixture(t);
  const dest = path.join(root, "public");
  fs.mkdirSync(dest);
  const generate = () => execFileSync(process.execPath, ["scripts/sync-installers.mjs", "--website", root], { cwd: path.join(root, "checkout") });
  signedCheckout(root);
  generate();
  const check = () => execFileSync(process.execPath, ["scripts/sync-installers.mjs", "--website", root, "--check"], { cwd: path.join(root, "checkout"), stdio: "pipe" });
  check();
  const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
  if (process.platform !== "win32") {
    const stub = path.join(root, "curl");
    fs.writeFileSync(stub, [
      "#!/bin/sh",
      'while [ "$1" != "-o" ]; do shift; done',
      'cp "$SOURCE" "$2"',
    ].join("\n"), { mode: 0o755 });
    fs.writeFileSync(path.join(root, "sh"), '#!/bin/sh\nprintf "Verified %s" "$3"\n', { mode: 0o755 });
    const run = source => execFileSync("/bin/sh", [path.join(dest, "install.sh")], {
      env: { SOURCE: source, PATH: root + ":/usr/bin:/bin" }, encoding: "utf8", stdio: "pipe",
    });
    assert.equal(run(path.join(root, "checkout/install.sh")), "Verified v" + version);
    assert.throws(() => run("install.ps1"), /Installer verification failed/);
  }
  if (hasPowerShell) {
    const probe = 'param([string] $Version) Write-Output "Verified $Version"';
    const wrapper = path.join(dest, "install.ps1");
    const pinned = fs.readFileSync(wrapper, "utf8");
    const expected = createHash("sha256").update(probe).digest("hex");
    const run = () => execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
      function Get-FileHash { throw 'Get-FileHash unavailable' }
      function Invoke-WebRequest($Uri, $OutFile, [switch]$UseBasicParsing) {
        [IO.File]::WriteAllText($OutFile, '${probe}')
      }
      & ./public/install.ps1
    `], { cwd: root, encoding: "utf8", stdio: "pipe" });
    assert.throws(run, /Installer verification failed/);
    fs.writeFileSync(wrapper, pinned.replace(/[a-f0-9]{64}/, expected));
    assert.equal(run().trim(), "Verified v" + version);
    fs.writeFileSync(wrapper, pinned);
  }
  fs.appendFileSync(path.join(dest, "install.sh"), "# stale");
  assert.throws(check, /Stale website installer/);
});

test("PowerShell verifies the signed manifest and downloaded installer before execution", { skip: !hasPowerShell }, t => {
  const root = fixture(t);
  const { windows } = signedCheckout(root);
  const installer = "# Unswitch storage compatibility check v2\nparam([string] $Version)\nWrite-Output \"Ran fixture $Version\"\n";
  const digest = createHash("sha256").update(installer).digest("hex");
  const bytes = JSON.stringify({ ...manifest(digest), installers: { "install.ps1": digest } });
  const dir = path.dirname(windows);
  fs.copyFileSync("packaging/windows/unswitch.ps1", path.join(dir, "unswitch.ps1"));
  fs.writeFileSync(path.join(root, "release-manifest.json"), bytes);
  fs.writeFileSync(path.join(root, "SHA256SUMS.txt"), digest + "  " + file);
  fs.writeFileSync(path.join(root, "install.ps1"), installer);
  const sigPath = path.join(root, "release-manifest.json.sig");
  const run = () => execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $env:LOCALAPPDATA = $PWD.Path
    if (!$env:SystemRoot) { $env:SystemRoot = $PWD.Path }
    function Get-FileHash { throw 'Get-FileHash unavailable' }
    function Invoke-WebRequest($Uri, $OutFile, [switch]$UseBasicParsing) {
      $name = ([Uri]$Uri).Segments[-1]
      Copy-Item -LiteralPath (Join-Path $PWD $name) -Destination $OutFile
    }
    & ./checkout/packaging/windows/unswitch.ps1 update --version v0.2.0
  `], { cwd: root, encoding: "utf8", stdio: "pipe" });
  fs.writeFileSync(sigPath, signManifest(bytes + " "));
  assert.throws(run, /manifest signature/);
  fs.writeFileSync(sigPath, signManifest(bytes));
  assert.match(run(), /Ran fixture v0.2.0/);
  fs.appendFileSync(path.join(root, "install.ps1"), "# changed");
  assert.throws(run, /SHA-256 verification failed/);
});

test("failed metadata publication restores the active app, QEMU and Node.js", t => {
  const root = fixture(t);
  isolateStorageEnv(t);
  const oldApp = path.join(root, "releases", "0.2.0");
  const current = path.join(root, "current");
  const app = path.join(root, "staged");
  const parts = ["qemu", "node"];
  const staged = Object.fromEntries(parts.map(name => [name, path.join(root, name + "-new")]));
  const versions = () => parts.map(name => fs.readFileSync(path.join(root, "runtime", name, "version"), "utf8"));
  for (const dir of [oldApp, app]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(oldApp, current, process.platform === "win32" ? "junction" : "dir");
  for (const name of parts) {
    for (const [dir, version] of [[path.join(root, "runtime", name), "old"], [staged[name], "new"]]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "version"), version);
    }
  }
  const record = path.join(root, "release.json");
  fs.mkdirSync(record);
  assert.throws(() => publishRelease(root, "0.2.0", app, staged), /release\.json/);
  assert.equal(fs.realpathSync(current), oldApp);
  assert.deepEqual(versions(), ["old", "old"]);
  // The second part cannot move, so the first one goes back too.
  assert.throws(() => publishRelease(root, "0.2.0", app, { ...staged, node: path.join(root, "missing") }), /ENOENT/);
  assert.deepEqual(versions(), ["old", "old"]);
  assert.deepEqual(fs.readdirSync(path.join(root, "runtime")).sort(), ["node", "qemu"]);
  fs.rmdirSync(record);
  const { publishedDir } = publishRelease(root, "0.2.0", app, staged);
  assert.notEqual(publishedDir, oldApp);
  assert.equal(fs.existsSync(oldApp), true);
  assert.equal(fs.realpathSync(current), publishedDir);
  assert.deepEqual(versions(), ["new", "new"]);
  assert.deepEqual(fs.readdirSync(path.join(root, "runtime")).sort(), ["node", "qemu"]);
});

test("old releases are removed, except the previous one and any still in use", { skip: process.platform === "win32" }, async t => {
  const root = fixture(t);
  isolateStorageEnv(t);
  const releases = path.join(root, "releases");
  const add = name => {
    const dir = path.join(releases, name);
    fs.mkdirSync(path.join(dir, "server"), { recursive: true });
    return dir;
  };
  const publish = version => {
    const stage = path.join(root, "staged");
    fs.mkdirSync(stage);
    return path.basename(publishRelease(root, version, stage).publishedDir);
  };
  const names = () => fs.readdirSync(releases).sort();

  add("0.1.0");
  add("0.1.0.r1798437497670.33122");
  const running = add("0.1.1");
  const interrupted = add("0.2.0.staging.aB3dE6");
  const installing = add("0.2.0.staging.Zy9xW8");
  add("my-notes");
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(releases, "0.0.9"));
  const longAgo = new Date(Date.now() - 48 * 60 * 60_000);
  fs.utimesSync(interrupted, longAgo, longAgo);

  // The first release on record has no previous one, so nothing tells which to keep.
  assert.equal(publish("0.2.0"), "0.2.0");
  const before = names();
  assert.deepEqual(pruneReleases(execFileSync, root), []);
  assert.deepEqual(names(), before);

  const current = publish("0.2.0");
  assert.match(current, /^0\.2\.0\.r\d+\.\d+$/);
  const child = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('ready')"], {
    cwd: path.join(running, "server"), stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(child, "exit");
  try {
    await once(child.stdout, "data");
    // Without the list of running processes nothing is removed. Linux reads it from /proc.
    if (process.platform === "darwin") assert.deepEqual(pruneReleases(() => { throw new Error("no process list"); }, root), []);
    assert.deepEqual(pruneReleases(execFileSync, root).sort(), ["0.1.0", "0.1.0.r1798437497670.33122", path.basename(interrupted)]);
  } finally {
    child.stdin.end();
    await exited;
  }
  assert.deepEqual(names(), ["0.0.9", "0.1.1", "0.2.0", current, path.basename(installing), "my-notes"].sort());
  assert.equal(fs.existsSync(outside), true);
  assert.deepEqual(pruneReleases(execFileSync, root), ["0.1.1"]);
});

test("versioned source checkout selects the exact tag over a same-named branch", t => {
  const root = fixture(t);
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "tagged");
  const original = git("rev-parse", "HEAD");
  git("tag", "v0.2.0");
  git("commit", "--allow-empty", "-qm", "newer");
  git("branch", "v0.2.0");
  const latest = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/HEAD", latest);
  const data = fixture(t);
  fs.mkdirSync(path.join(data, "broker-private/storage-v2"), { recursive: true });
  assert.throws(() => updateSourceCheckout(execFileSync, root, "0.2.0", { HOME: data, UNSWITCH_DATA_DIR: data }), /encrypted Unswitch profile/);
  assert.equal(git("rev-parse", "HEAD"), latest);
  const empty = fixture(t);
  const cleanEnv = { HOME: empty, XDG_DATA_HOME: empty, LOCALAPPDATA: empty, APPDATA: empty, UNSWITCH_DATA_DIR: empty };
  updateSourceCheckout(execFileSync, root, "0.2.0", cleanEnv);
  assert.equal(git("rev-parse", "HEAD"), original);
  updateSourceCheckout(execFileSync, root, undefined, cleanEnv);
  assert.equal(git("rev-parse", "HEAD"), latest);
  assert.throws(() => updateSourceCheckout(execFileSync, root, "main", cleanEnv), /Invalid source tag/);
});

test("installers require declared, present readers for each encrypted profile format, independent of release version", t => {
  const root = fixture(t);
  const env = { HOME: root, UNSWITCH_DATA_DIR: path.join(root, "data") };
  const profile = path.join(env.UNSWITCH_DATA_DIR, "broker-private");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "storage.binding"), "fixture");
  const stage = path.join(root, "stage");
  fs.mkdirSync(path.join(stage, "server/store"), { recursive: true });
  const pkg = path.join(stage, "package.json");
  const reader = "server/store/profile.ts";
  fs.writeFileSync(pkg, JSON.stringify({ version: "999.0.0" }));
  assert.throws(() => requireStorageReader(stage, env), /encrypted Unswitch profile/);
  fs.writeFileSync(pkg, JSON.stringify({ version: "0.0.1", unswitchStorageReaders: { 2: reader } }));
  assert.throws(() => requireStorageReader(stage, env), /encrypted Unswitch profile/);
  fs.writeFileSync(path.join(stage, reader), "export function unlockProfile() {}");
  requireStorageReader(stage, env);
  fs.mkdirSync(path.join(profile, "storage-v2"));
  fs.mkdirSync(path.join(profile, "storage-v3"));
  assert.throws(() => requireStorageReader(stage, env), /encrypted Unswitch profile/);
  // Exercise the generated WSL policy without importing or touching a distro.
  const win = fs.readFileSync("install.ps1", "utf8");
  const embedded = win.split("$storageGuard = @'")[1].split("<<'JS'\n")[1].split("\nJS\n")[0];
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-", "reader", stage],
    { input: embedded, env, stdio: "pipe" }), /encrypted Unswitch profile/);
});

test("installer refuses to mutate overlapping paths and linked storage before setup", { skip: process.platform === "win32" }, t => {
  const root = fixture(t);
  const data = path.join(root, "store");
  fs.mkdirSync(data, { mode: 0o700 });
  const env = { HOME: root, PATH: process.env.PATH, UNSWITCH_DATA_DIR: data };
  const alias = path.join(root, "linked");
  fs.symlinkSync(data, alias);
  for (const dir of [root, data, path.join(data, "code"), path.join(alias, "code")]) {
    assert.throws(() => assertSeparateInstall(dir, env), /overlap/);
    assert.throws(() => execFileSync("sh", ["install.sh", "--dir", dir], { env, stdio: "pipe" }), /overlap/);
  }
  assert.deepEqual(fs.readdirSync(data), []);
  assert.equal(fs.statSync(data).mode & 0o777, 0o700);
});
