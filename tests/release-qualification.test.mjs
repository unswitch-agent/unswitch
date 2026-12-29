import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { browserImageCacheKey, guestCacheKey } from "../scripts/guest-cache-key.mjs";
import { BUILD_SOURCE_INPUTS } from "../server/guest/build-inputs.mjs";
import { CUDA_INPUTS } from "../scripts/reuse-cuda-archive.mjs";
import { CUDA_LIBRARIES } from "../shared/cuda-runner.mjs";
import { supportsNode } from "../shared/node-support.mjs";

const read = file => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const pinFile = "packaging/toolchain-pins.json";
const pins = JSON.parse(read(pinFile));
const ci = read(".github/workflows/ci.yml");
const release = read(".github/workflows/release.yml");
const guest = read(".github/actions/build-guest/action.yml");

test("runtime admission checks each supported LTS line independently", () => {
  const { version, minimums } = pins.node;
  assert.ok(supportsNode(version, minimums));
  for (const floor of Object.values(minimums)) {
    assert.ok(supportsNode("v" + floor, minimums));
    const [major, minor, patch] = floor.split(".").map(Number);
    assert.ok(supportsNode([major, minor, patch + 1].join("."), minimums));
    assert.ok(!supportsNode([major, minor - 1, 999].join("."), minimums));
    assert.ok(!supportsNode(floor + "-rc.1", minimums));
  }
  for (const invalid of ["22.22.3", "24.0.0", "26.9.0", "27.99.0", "", "22.24", "22.24.0x"]) {
    assert.ok(!supportsNode(invalid, minimums), invalid);
  }
  assert.ok(!supportsNode("22.24.1", { 22: "22.24.2" }));
});

test("installer, WSL rootfs, package engines and all CI builders agree on supported Node versions", () => {
  const { version, minimums } = pins.node;
  const engines = Object.values(minimums).map(value => "^" + value).join(" || ");
  assert.equal(JSON.parse(read("package.json")).engines.node, engines);
  assert.equal(JSON.parse(read("package-lock.json")).packages[""].engines.node, engines);
  for (const workflow of [ci, guest, release, read(".github/workflows/disclosure-eval.yml"), read(".github/workflows/install-links.yml")]) {
    const doc = parse(workflow);
    const steps = doc.runs?.steps ?? Object.values(doc.jobs).flatMap(job => job.steps ?? []);
    const setups = steps.filter(step => step.uses?.startsWith("actions/setup-node@"));
    assert.ok(setups.length > 0);
    for (const step of setups) assert.equal(step.with["node-version"], version);
  }
  assert.doesNotMatch(read("install.sh"), /command -v (?:node|npm)\b/, "an installation brings its own Node.js");
  const dockerfile = read("packaging/windows/wsl-runtime.Dockerfile");
  assert.doesNotMatch(dockerfile, /^FROM node:/m);
  assert.match(dockerfile, /^COPY node\.tar\.xz /m);
  assert.match(read("packaging/windows/build-wsl-runtime.sh"), /toolchain-pins\.json[\s\S]*sha256sum --check -[\s\S]*docker build/);
});

test("Windows WSL images and upgrades include the virtio network firmware", () => {
  const dockerfile = read("packaging/windows/wsl-runtime.Dockerfile");
  assert.match(dockerfile, /apt-get install -y --no-install-recommends "\$QEMU_PKG" ipxe-qemu/);
  assert.match(dockerfile, /for pkg in qemu-system-common "\$QEMU_PKG" ipxe-qemu/);
  const builder = read("packaging/windows/build-wsl-runtime.sh");
  assert.match(builder, /test -s \/usr\/lib\/ipxe\/qemu\/efi-virtio\.rom/);
  assert.match(builder, /for pkg in qemu-system-common \$qemu_pkg ipxe-qemu/);
  const installer = read("install.ps1");
  assert.match(installer, /apt-get install -y --no-install-recommends "\$qemu_pkg" ipxe-qemu/);
  assert.match(installer, /if \[ ! -s \/usr\/lib\/ipxe\/qemu\/efi-virtio\.rom \]; then[\s\S]*apt-get install -y --no-install-recommends --no-remove ipxe-qemu[\s\S]*test -s \/usr\/lib\/ipxe\/qemu\/efi-virtio\.rom/);
});

test("guest caches expire when only toolchain pins change", t => {
  const root = mkdtempSync(join(tmpdir(), "guest-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of [...BUILD_SOURCE_INPUTS, "package-lock.json", pinFile, "scripts/prepare-guest-toolchains.sh"]) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  const initial = guestCacheKey(root);
  assert.equal(initial, guestCacheKey(process.cwd()));
  writeFileSync(join(root, pinFile), JSON.stringify({ ...pins, rust: { version: "0.0.1" } }, null, 2) + "\n");
  assert.notEqual(initial, guestCacheKey(root));
  for (const workflow of [release, guest]) assert.match(workflow, /node scripts\/guest-cache-key\.mjs/);
});

test("a saved browser image expires with everything that decides what it holds", t => {
  const root = mkdtempSync(join(tmpdir(), "browser-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The assembler names the files it copies into the image.
  const copied = [...readFileSync("server/guest/browser-image-assembler.mjs", "utf8").matchAll(/repoRoot, "([^"]+\.(?:mjs|py))"/g)].map(match => match[1]);
  assert.ok(copied.length >= 5);
  const own = [...copied, "server/guest/browser-image-assembler.mjs", "server/guest/offline-downloads.mjs", "server/guest/browser-alpine-cache.ts", "server/broker/browser-guest-installer.ts",
    "scripts/install-browser-image.ts", "shared/browser-guest-pins.json"];
  for (const file of [...BUILD_SOURCE_INPUTS, "package-lock.json", pinFile, "scripts/prepare-guest-toolchains.sh", ...own]) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  const initial = browserImageCacheKey(root), guest = guestCacheKey(root);
  const changes = (file, text) => {
    const before = readFileSync(join(root, file), "utf8");
    writeFileSync(join(root, file), text(before));
    assert.notEqual(browserImageCacheKey(root), initial, file);
    writeFileSync(join(root, file), before);
    assert.equal(browserImageCacheKey(root), initial, file);
  };
  for (const file of own) changes(file, text => text + "\n");
  changes("packaging/guest/alpine-pins.json", text => text + "\n"); // The base guest.
  changes("package-lock.json", text => {
    const lock = JSON.parse(text);
    lock.packages["node_modules/playwright-core"].integrity = "sha512-fixture";
    return JSON.stringify(lock);
  });
  assert.equal(guestCacheKey(root), guest);
});

test("main keeps the Linux model program that a release restores", () => {
  // A cache is found only under the same key and path, and a tag finds only the caches of main besides its own.
  const [restore, save] = ["restore", "save"].map(kind => parse(guest).runs.steps
    .find(step => step.uses?.startsWith("actions/cache/" + kind + "@") && step.with.path.endsWith("/local-llm.tgz")));
  const wanted = parse(release).jobs["build-platform"].steps.find(step => step.id === "local-llm-cache");
  assert.deepEqual(restore.with, wanted.with);
  assert.deepEqual(save.with, wanted.with);
  const build = parse(guest).runs.steps.find(step => step.run?.includes("npm run build:local-llm"));
  assert.match(build.run, /tar -czf "\$RUNNER_TEMP\/local-llm\.tgz" -C server\/local-llm\/build llama-server llama\.cpp-LICENSE$/m);
  for (const step of [restore, build, save]) {
    assert.ok(step.if.startsWith("runner.os == 'Linux' && github.ref == 'refs/heads/main'"), step.name);
  }
});

test("nothing is published unless every policy check ran and passed", () => {
  const { jobs } = parse(release);
  assert.ok(jobs.publish.needs.includes("qualify"));
  assert.match(jobs.publish.if, /&& needs\.qualify\.result == 'success'$/);
  assert.equal(jobs.qualify.uses, "./.github/workflows/ci.yml");
  assert.equal(jobs.qualify.if, undefined);

  const { "policy-verification": policy, verdict } = parse(ci).jobs;
  assert.equal(policy["runs-on"], "macos-15");
  // A pull request may leave this job to the merge queue, and the queue may reuse a pass on the same files.
  // Releases, manual and scheduled runs and main always run it, whatever an earlier job found.
  const found = { linux_passed: "true", windows_passed: "true", macos_passed: "true", defer_mac: "true" };
  const always = ["push", "workflow_dispatch", "schedule"];
  for (const event_name of always) {
    assert.equal(runInNewContext(policy.if, { github: { event_name }, needs: { earlier: { outputs: found } } }), true, event_name);
  }
  assert.equal(policy["continue-on-error"], undefined);
  for (const cmd of ["check:policy-kernel", "check:mutations", "check:cargo-mutants", "check:formal", "verify:policy-kernel"]) {
    const step = policy.steps.find(item => item.run?.includes("npm run " + cmd));
    assert.ok(step, cmd);
    assert.equal(step["continue-on-error"], undefined, cmd);
    // Only a recorded pass can skip a check, and a release never looks for one.
    assert.ok([undefined, "steps.proof.outputs.passed != 'true'"].includes(step.if), cmd);
  }
  const lookup = policy.steps.find(step => step.id === "earlier");
  assert.match(lookup.if, /&& !inputs\.release &&/);

  // The verdict fails the called workflow, so qualify cannot succeed without policy verification.
  const green = Object.fromEntries(verdict.needs.map(name => [name, { result: "success" }]));
  green.earlier.outputs = found;
  for (const EVENT of always) {
    const run = results => spawnSync(process.execPath, ["-e", verdict.steps[0].run], {
      env: { ...process.env, EVENT, RESULTS: JSON.stringify(results) },
    }).status;
    assert.equal(run(green), 0);
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.equal(run({ ...green, "policy-verification": { result } }), 1, EVENT + " " + result);
    }
  }
});

test("publication requires same-ref CI, verified helper components and installer provenance", () => {
  const { permissions, jobs } = parse(release);
  assert.deepEqual(permissions, { contents: "read" });
  assert.equal(jobs.qualify.uses, "./.github/workflows/ci.yml");
  assert.equal(jobs.qualify.with.release, "${{ startsWith(github.ref, 'refs/tags/v') }}");
  assert.deepEqual(jobs.publish.needs, ["build-app", "build-platform", "build-cuda", "qualify"]);
  assert.equal(jobs.publish.if, "startsWith(github.ref, 'refs/tags/v') && needs.qualify.result == 'success'");
  assert.equal(jobs.publish.permissions.contents, "write");
  const steps = jobs.publish.steps;
  assert.ok(steps.some(step => /^actions\/download-artifact@[a-f0-9]{40}$/.test(step.uses)));
  const signing = steps.find(step => step.run?.includes("gcloud kms asymmetric-sign"));
  assert.ok(steps.some(step => step.with?.workload_identity_provider === "${{ vars.RELEASE_WIF_PROVIDER }}"));
  assert.equal(jobs.publish.permissions["id-token"], "write");
  assert.match(signing.run, /--input-file=release-manifest.json[\s\S]*openssl dgst -sha256 -verify .*release-key.pub[\s\S]*-signature release-manifest.json.sig release-manifest.json/);
  assert.ok(steps.find(step => step.run?.includes("const installers")).run.includes('["install.sh", "install.ps1"]'));
  const subjects = steps.find(step => step.uses?.startsWith("actions/attest-build-provenance@")).with["subject-path"];
  for (const file of ["install.sh", "install.ps1", "release-manifest.json", "release-manifest.json.sig"]) {
    assert.ok(subjects.split("\n").some(line => line.endsWith("/" + file)));
  }
  const publish = steps.find(step => step.run?.includes("gh release create"));
  assert.ok(steps.indexOf(signing) < steps.indexOf(publish));
  assert.match(publish.run, /release-manifest\.json\.sig/);
  assert.match(publish.run, /commits\/\$tag.*\$GITHUB_SHA[\s\S]*gh release create[\s\S]*--verify-tag/);
  const builds = jobs["build-platform"].steps;
  for (const [project, component] of [["disclosure", "reviewer"], ["local-llm", "local-llm"]]) {
    const build = builds.find(step => step.run?.includes("npm run build:" + component));
    assert.ok(build.if.includes("cache-hit"));
    const install = build.run.split("\n").find(line => line.includes("cmake --install"));
    const args = install.trim().split(/\s+/);
    assert.equal(args[args.indexOf("--install") + 1], "server/" + project + "/build/cmake");
    assert.equal(args[args.indexOf("--component") + 1], component);
    assert.equal(args[args.indexOf("--prefix") + 1], '"$RUNNER_TEMP/helpers/' + project + '/build"');
  }
  const cuda = jobs["build-cuda"];
  assert.equal(cuda["runs-on"], "ubuntu-24.04");
  assert.equal(cuda.steps.find(step => step.uses?.startsWith("actions/upload-artifact@")).with.name, "release-cuda-linux-x64");
  // Without a clear answer that the last archive can be reused, it is built.
  const cudaStep = start => cuda.steps.find(step => step.name?.startsWith(start));
  const reuse = cudaStep("Reuse the latest release's CUDA archive");
  assert.ok(reuse["continue-on-error"] && reuse.run.includes("node scripts/reuse-cuda-archive.mjs"));
  for (const [start, reused, hit, runs] of [
    ["Restore", "true", undefined, false], ["Restore", undefined, undefined, true],
    ["Build", "true", undefined, false], ["Build", undefined, "true", false], ["Build", undefined, undefined, true], ["Build", undefined, "false", true],
    ["Save", "true", undefined, false], ["Save", undefined, "true", false], ["Save", undefined, undefined, true],
  ]) {
    const { if: condition } = cudaStep(start + " CUDA local-llm archive");
    const steps = { [reuse.id]: { outputs: { reused } }, "cuda-cache": { outputs: { "cache-hit": hit } } };
    assert.equal(runInNewContext(condition.replaceAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/g, 'steps["$1"].outputs["$2"]'), { steps }), runs, [start, reused, hit].join());
  }
  // The cached archive and the reused one stand for the same files.
  for (const start of ["Restore", "Save"]) {
    const [, files] = /hashFiles\((.*)\)/.exec(cudaStep(start + " CUDA local-llm archive").with.key);
    assert.deepEqual(files.split(", ").map(file => file.slice(1, -1)), CUDA_INPUTS);
  }
  const cudaBuild = read("packaging/linux/build-cuda-runner.sh");
  assert.match(cudaBuild, /^IMAGE="nvidia\/cuda@sha256:[a-f0-9]{64}"$/m);
  // The libraries carry their major version in their names, so the toolkit cannot move on without them.
  const [, major] = /find_package\(CUDAToolkit (\d+)\./.exec(read("server/local-llm/CMakeLists.txt"));
  for (const library of CUDA_LIBRARIES) assert.ok(library.endsWith(".so." + major), library);
  const archiveStep = builds.find(step => step.run?.includes("packaging/mac/build-helpers.sh"));
  assert.ok(archiveStep, "release.yml must precompile macOS Swift helpers via packaging/mac/build-helpers.sh");
  assert.match(archiveStep.run, /helper_dirs\+=\(calendar\/build mac-helpers\/build\)/);
});
