import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { nvidiaCard } from "../cli/cuda-runner.mjs";
import { CUDA_INPUTS } from "../scripts/reuse-cuda-archive.mjs";
import { CUDA_FILES } from "../shared/cuda-runner.mjs";
import { signedCheckout, signManifest } from "./helpers/release-signing.mjs";

const windows = process.platform === "win32";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-cuda-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

/** Stands in for the NVIDIA driver's own tool. */
function smi(dir, answer, status = 0) {
  const file = path.join(fs.mkdtempSync(path.join(dir, "smi-")), "nvidia-smi");
  fs.writeFileSync(file, `#!/bin/sh\ncat <<'END'\n${answer}\nEND\nexit ${status}\n`, { mode: 0o755 });
  return [file];
}

/** A release with a CUDA archive, and a computer with a card to install it on. */
async function release(t, change = () => {}) {
  const dir = fixture(t);
  const source = path.join(dir, "source");
  fs.mkdirSync(path.join(source, "cuda"), { recursive: true });
  for (const name of CUDA_FILES) fs.writeFileSync(path.join(source, "cuda", name), `${name} 1`);
  change(path.join(source, "cuda"));
  const file = "unswitch-cuda-linux-x64.tar.gz";
  const archive = execFileSync("tar", ["-czf", "-", "-C", source, "cuda"]);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const manifest = { repository: "unswitch-agent/unswitch", version: "0.2.0", tag: "v0.2.0", assets: { "cuda-linux-x64": { file, sha256 } } };
  const served = { archive, manifest, sign: signManifest };
  const downloads = [];
  const { addCudaRunner } = await signedCheckout(dir).updater();
  const installRoot = path.join(dir, "install");
  const stage = (name) => {
    const stageDir = path.join(installRoot, "releases", name);
    fs.mkdirSync(stageDir, { recursive: true });
    return stageDir;
  };
  const add = (stageDir, options = {}) => addCudaRunner({
    stageDir, installRoot, version: "v0.2.0", platform: "linux", arch: "x64",
    manifestBaseUrl: "https://github.com/unswitch-agent/unswitch/releases/download/v0.2.0",
    nvidiaTools: smi(dir, "8.9, 580.65.06"),
    async fetchImpl(url) {
      const name = String(url).split("/").at(-1);
      const bytes = JSON.stringify(served.manifest);
      if (name === "release-manifest.json") return new Response(bytes);
      if (name === "release-manifest.json.sig") return new Response(served.sign(bytes));
      if (name === "SHA256SUMS.txt") return new Response(`${sha256}  ${file}`);
      assert.equal(name, file);
      downloads.push(name);
      return new Response(served.archive);
    },
    ...options,
  });
  const publish = (stageDir) => {
    fs.rmSync(path.join(installRoot, "current"), { force: true });
    fs.symlinkSync(stageDir, path.join(installRoot, "current"));
  };
  return { dir, served, downloads, stage, add, publish };
}

const build = (stageDir) => path.join(stageDir, "server/local-llm/build");
const left = (stageDir) => (fs.existsSync(build(stageDir)) ? fs.readdirSync(build(stageDir)) : []);

describe("local models on an NVIDIA card", { skip: windows }, () => {
  it("asks the driver whether a card can be used", (t) => {
    const dir = fixture(t);
    assert.equal(nvidiaCard([path.join(dir, "missing")]), "none");
    for (const [answer, status, expected] of [
      ["7.5, 580.65.06", 0, "usable"],
      ["12.0, 595.10", 0, "usable"],
      ["6.1, 580.65.06\n8.6, 580.65.06", 0, "usable"],
      ["6.1, 580.65.06", 0, "old"],
      ["8.9, 572.16", 0, "old"],
      ["[N/A], [N/A]", 0, "old"],
      ["", 0, "none"],
      ['Field "compute_cap" is not a valid field to query.', 2, "old"],
      ["No devices were found", 6, "none"],
      ["NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.", 9, "none"],
    ]) {
      assert.equal(nvidiaCard(smi(dir, answer, status)), expected, answer);
    }
  });

  it("downloads the program once, and carries it over to the next release", async (t) => {
    const { downloads, stage, add, publish } = await release(t, (cuda) => fs.writeFileSync(path.join(cuda, "extra.so"), "not listed"));
    const first = stage("0.2.0");
    assert.equal(await add(first), "downloaded");
    const files = path.join(build(first), "cuda");
    assert.deepEqual(fs.readdirSync(files).sort(), [...CUDA_FILES, "archive.json"].sort(), "a file the app does not know is not unpacked");
    assert.deepEqual(left(first), ["cuda"]);
    assert.equal(fs.statSync(path.join(files, "llama-server")).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(files, "libcudart.so.13")).mode & 0o777, 0o644);

    publish(first);
    const second = stage("0.3.0");
    assert.equal(await add(second), "reused");
    assert.equal(downloads.length, 1);
    assert.deepEqual(left(second), ["cuda"]);
    assert.equal(fs.readFileSync(path.join(build(second), "cuda/libcublas.so.13"), "utf8"), "libcublas.so.13 1");
    fs.rmSync(first, { recursive: true });
    assert.equal(fs.readFileSync(path.join(build(second), "cuda/llama-server"), "utf8"), "llama-server 1", "it does not depend on the old release");

    // A copy that is no longer what the archive held is never carried over.
    publish(second);
    const library = path.join(build(second), "cuda/libcublas.so.13");
    fs.rmSync(library);
    fs.writeFileSync(library, "changed");
    assert.equal(await add(stage("0.4.0")), "downloaded");
    assert.equal(downloads.length, 2);
  });

  it("leaves nothing behind when the archive cannot be trusted, and setup continues", async (t) => {
    const warned = t.mock.method(console, "warn", () => {});
    const altered = await release(t);
    altered.served.archive = Buffer.concat([altered.served.archive, Buffer.from("x")]);
    const linked = await release(t, (cuda) => {
      fs.rmSync(path.join(cuda, "libcudart.so.13"));
      fs.symlinkSync("/usr/lib/libcudart.so.13", path.join(cuda, "libcudart.so.13"));
    });
    const incomplete = await release(t, (cuda) => fs.rmSync(path.join(cuda, "NVIDIA-EULA.txt")));
    const unsigned = await release(t);
    unsigned.served.sign = () => Buffer.alloc(384);
    for (const [name, one] of Object.entries({ altered, linked, incomplete, unsigned })) {
      const stageDir = one.stage("0.2.0");
      assert.equal(await one.add(stageDir), "failed", name);
      assert.deepEqual(left(stageDir), [], name);
    }
    assert.equal(unsigned.downloads.length, 0);
    assert.equal(warned.mock.callCount(), 4);
    for (const call of warned.mock.calls) assert.match(call.arguments[0], /local models will run on the processor/);
  });

  it("downloads nothing where the program cannot be used or is not wanted", async (t) => {
    const said = t.mock.method(console, "log", () => {});
    const { dir, served, downloads, stage, add } = await release(t);
    const stageDir = stage("0.2.0");
    assert.equal(await add(stageDir, { nvidiaTools: [] }), "skipped");
    assert.equal(await add(stageDir, { platform: "darwin", arch: "arm64" }), "skipped");
    assert.equal(await add(stageDir, { arch: "arm64" }), "skipped");
    assert.equal(said.mock.callCount(), 0);
    assert.equal(await add(stageDir, { nvidiaTools: smi(dir, "6.1, 580.65.06") }), "skipped");
    assert.match(said.mock.calls[0].arguments[0], /GTX 16, RTX 20 or newer model and NVIDIA driver 580/);
    process.env.UNSWITCH_SKIP_GPU = "1";
    try {
      assert.equal(await add(stageDir), "skipped");
    } finally {
      delete process.env.UNSWITCH_SKIP_GPU;
    }
    served.manifest = { ...served.manifest, assets: {} };
    assert.equal(await add(stageDir), "skipped", "a release without the archive");
    assert.deepEqual(downloads, []);
    assert.deepEqual(left(stageDir), []);
  });

  it("a release takes over the last archive only when it was made from the same files", async (t) => {
    const dir = fixture(t);
    const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { cwd, stdio: "pipe" });
    const { root } = signedCheckout(dir);
    for (const file of CUDA_INPUTS) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.copyFileSync(file, path.join(root, file));
    }
    const commit = () => {
      git(root, "add", "-A", "-f");
      git(root, "commit", "-q", "-m", "fixture");
    };
    git(root, "init", "-q");
    commit();
    git(root, "tag", "v0.2.0");

    const archive = Buffer.from("the archive of v0.2.0");
    const asset = { file: "unswitch-cuda-linux-x64.tar.gz", sha256: createHash("sha256").update(archive).digest("hex") };
    let checkouts = 0;
    /** Runs the script as the release workflow does: in a checkout that has only the commit it releases. */
    const reuse = async ({ assets = { "cuda-linux-x64": asset }, served = archive, sign = signManifest } = {}) => {
      const work = path.join(dir, `work-${++checkouts}`);
      git(dir, "clone", "-q", "--depth=1", pathToFileURL(root).href, work);
      const { reuseCudaArchive } = await import(pathToFileURL(path.join(work, "scripts/reuse-cuda-archive.mjs")).href);
      const manifest = JSON.stringify({ repository: "unswitch-agent/unswitch", version: "0.2.0", tag: "v0.2.0", assets });
      const files = {
        "latest/download/release-manifest.json": manifest,
        "latest/download/release-manifest.json.sig": sign(manifest),
        [`download/v0.2.0/${asset.file}`]: served,
      };
      const asked = [];
      const target = path.join(work, "archive.tar.gz");
      const result = await reuseCudaArchive(target, {
        cwd: work,
        async fetchImpl(url) {
          asked.push(String(url).split("/releases/")[1]);
          return new Response(files[asked.at(-1)]);
        },
      }).catch((error) => ({ error: error.message }));
      return { ...result, downloaded: asked.includes(`download/v0.2.0/${asset.file}`), kept: fs.existsSync(target) && fs.readFileSync(target, "utf8") };
    };

    fs.writeFileSync(path.join(root, "README.md"), "Something else changed.\n");
    commit();
    assert.deepEqual(await reuse(), { tag: "v0.2.0", downloaded: true, kept: "the archive of v0.2.0" });
    assert.deepEqual(await reuse({ assets: {} }), { reason: "v0.2.0 has no CUDA archive", downloaded: false, kept: false });

    const altered = await reuse({ served: Buffer.from("another archive") });
    assert.match(altered.error, /SHA-256 verification failed/);
    assert.equal(altered.kept, false);
    const unsigned = await reuse({ sign: () => Buffer.alloc(384) });
    assert.match(unsigned.error, /signature/);
    assert.deepEqual([unsigned.downloaded, unsigned.kept], [false, false]);

    for (const file of CUDA_INPUTS) {
      const before = fs.readFileSync(path.join(root, file));
      fs.appendFileSync(path.join(root, file), "\n");
      commit();
      assert.deepEqual(await reuse(), { reason: `${file} changed since v0.2.0`, downloaded: false, kept: false });
      fs.writeFileSync(path.join(root, file), before);
      commit();
    }
    assert.equal((await reuse()).tag, "v0.2.0", "a change that was taken back does not matter");
  });

  it("both installers add it to the verified release before they switch to it", () => {
    const sh = fs.readFileSync("install.sh", "utf8");
    const release = sh.slice(sh.lastIndexOf('verify_qemu_staged "$STAGE_DIR'));
    assert.match(release, /cli\/add-cuda-runner\.mjs" "\$STAGE_DIR" "\$UNSWITCH_HOME" "\$RELEASE_BASE" "v\$REL_VERSION" \|\|[\s\S]*publish_staged_release/);
    const ps1 = fs.readFileSync("install.ps1", "utf8");
    assert.match(ps1, /verify-bundle\.mjs \/opt\/unswitch\/guest[\s\S]*cli\/add-cuda-runner\.mjs "\$stage" "\$base" "\$gpuBase" "v\$relVer" \|\|[\s\S]*mv "\$stage" "\$publish"/);
    assert.match(ps1, /-ScriptArgs @\(\$relVer, \$installMode, \$gpuBase\) -StdinFile \$appArchive/);
  });
});
