import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { updateSourceCheckout, publishRelease, verifiedRelease } from "../cli/release-install.mjs";
import { performUpdate } from "../cli/updater.mjs";
import { syncInstallers } from "../scripts/sync-installers.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

const file = "unswitch-app-v0.2.0.tar.gz";
const manifest = sha256 => ({
  version: "0.2.0",
  tag: "v0.2.0",
  assets: { app: { file, sha256 } },
});

test("standalone helpers match the CLI and PowerShell sources", () => {
  syncInstallers(true);
  if (process.platform !== "win32") execFileSync("sh", ["-n", "install.sh"]);
  const installer = fs.readFileSync("install.ps1", "utf8");
  assert.match(installer, /--signer-workflow .*release\.yml[\s\S]*--source-ref .*refs\/tags\/[\s\S]*--deny-self-hosted-runners/);
  assert.match(installer, /verify-bundle\.mjs \/opt\/unswitch\/guest \|\| \{[\s\S]*mv "\$stage" "\$publish"/);
  const wrapper = fs.readFileSync("packaging/windows/unswitch.ps1", "utf8");
  assert.match(wrapper, /Assert-ReleaseAttestation \$installer \$tag\s+& \$installer -Version \$tag/);
});

test("generated Unix bootstrap runs without a checkout and refuses failed attestations", { skip: process.platform === "win32" }, t => {
  const root = fixture(t);
  const source = fs.readFileSync("install.sh", "utf8");
  const embedded = source.slice(source.indexOf("RELEASE_HELPER="), source.indexOf("verify_qemu_staged()"));
  const env = { SCRATCH: root, PATH: root + ":/usr/bin:/bin" };
  execFileSync("sh", ["-s"], { input: embedded, env });
  const gh = path.join(root, "gh");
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
  fs.writeFileSync(gh, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.throws(run, /verify release provenance/);
  assert.equal(fs.existsSync(assets), false);
  fs.writeFileSync(gh, '#!/bin/sh\ntest "$1" = attestation && test "$2" = verify && test -s "$3"\n');
  assert.equal(run().trim(), "0.2.0");
  assert.equal(fs.readFileSync(assets, "utf8"), "app\t" + file + "\t" + digest + "\nguest-linux-x64\t" + guest + "\t" + digest + "\n");
});

test("provenance is bound to exact manifest bytes, workflow, tag, filenames and digests", t => {
  const filename = path.join(fixture(t), "release-manifest.json");
  const digest = "a".repeat(64);
  const doc = manifest(digest);
  const bytes = JSON.stringify(doc, null, 2) + "\n";
  fs.writeFileSync(filename, bytes);
  const sums = digest + "  " + file;
  const verify = (run, text = sums, tag = "v0.2.0") => verifiedRelease(run, filename, text, tag, "linux", "x64", true);
  const attest = (cmd, args) => {
    assert.equal(cmd, "gh");
    assert.deepEqual(args, [
      "attestation", "verify", filename, "--hostname", "github.com", "--repo", "unswitch-agent/unswitch",
      "--signer-workflow", "unswitch-agent/unswitch/.github/workflows/release.yml",
      "--source-ref", "refs/tags/v0.2.0", "--deny-self-hosted-runners",
    ]);
    assert.equal(fs.readFileSync(args[2], "utf8"), bytes);
  };
  assert.deepEqual(verify(attest).assets, [{ key: "app", file, sha256: digest }]);
  assert.throws(() => verify(attest, sums, "v0.1.0"), /requested tag/);
  assert.throws(() => verify(attest, sums.replace(digest, "b".repeat(64))), /checksum/);
  assert.throws(() => verify(attest, ""), /checksum/);
  doc.assets.app.file = "different.tar.gz";
  fs.writeFileSync(filename, JSON.stringify(doc));
  assert.throws(() => verify(() => true), /filename/);
  doc.tag = "v0.1.0";
  fs.writeFileSync(filename, JSON.stringify(doc));
  assert.throws(() => verify(() => true), /requested tag/);
});

test("unverified manifests and incompatible managed guests stop updates before publication", async t => {
  const root = fixture(t);
  const src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "server/guest"), { recursive: true });
  fs.mkdirSync(path.join(src, "packaging"));
  const minimums = { [process.versions.node.split(".")[0]]: process.versions.node };
  fs.writeFileSync(path.join(src, "packaging/toolchain-pins.json"), JSON.stringify({ node: { minimums } }));
  fs.writeFileSync(path.join(src, "server/guest/verify-bundle.mjs"), 'if (process.argv[2] === "/opt/unswitch/guest") process.exit(1);');
  const archive = execFileSync("tar", ["-czf", "-", "-C", src, "."]);
  const digest = createHash("sha256").update(archive).digest("hex");
  let trusted = false;
  let obsoleteNode = true;
  let downloaded = false;
  let stopped = false;
  t.mock.method(childProcess, "execFileSync", (cmd, args, options) => {
    if (obsoleteNode && args[0] === "--version") return "v0.0.0";
    if (cmd !== "gh") return execFileSync(cmd, args, options);
    if (!trusted) throw new Error("No provenance");
  });
  const options = {
    installRoot: root,
    version: "0.2.0",
    platform: "linux", arch: "x64", managedWsl: true, skipNpmInstall: true, skipIconRefresh: true,
    fetchImpl(url) {
      if (String(url).endsWith("/release-manifest.json")) return Response.json(manifest(digest));
      if (String(url).endsWith("/SHA256SUMS.txt")) return new Response(digest + "  " + file);
      assert.ok(String(url).endsWith("/" + file));
      downloaded = true;
      return new Response(archive);
    },
    onBeforePublish() { stopped = true; },
  };
  await assert.rejects(performUpdate(options), /verify release provenance/);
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

test("failed metadata publication restores both the active app and QEMU", t => {
  const root = fixture(t);
  const oldApp = path.join(root, "releases", "0.2.0");
  const current = path.join(root, "current");
  const app = path.join(root, "staged");
  const qemu = path.join(root, "runtime", "qemu");
  const stagedQemu = path.join(root, "qemu-new");
  for (const dir of [oldApp, app, qemu, stagedQemu]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(oldApp, current, process.platform === "win32" ? "junction" : "dir");
  fs.writeFileSync(path.join(qemu, "version"), "old");
  fs.writeFileSync(path.join(stagedQemu, "version"), "new");
  const record = path.join(root, "release.json");
  fs.mkdirSync(record);
  assert.throws(() => publishRelease(root, "0.2.0", app, stagedQemu), /release\.json/);
  assert.equal(fs.realpathSync(current), oldApp);
  assert.equal(fs.readFileSync(path.join(qemu, "version"), "utf8"), "old");
  fs.rmdirSync(record);
  const { publishedDir } = publishRelease(root, "0.2.0", app, stagedQemu);
  assert.notEqual(publishedDir, oldApp);
  assert.equal(fs.existsSync(oldApp), true);
  assert.equal(fs.realpathSync(current), publishedDir);
  assert.equal(fs.readFileSync(path.join(qemu, "version"), "utf8"), "new");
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
  updateSourceCheckout(execFileSync, root, "0.2.0");
  assert.equal(git("rev-parse", "HEAD"), original);
  updateSourceCheckout(execFileSync, root);
  assert.equal(git("rev-parse", "HEAD"), latest);
  assert.throws(() => updateSourceCheckout(execFileSync, root, "main"), /Invalid source tag/);
});
