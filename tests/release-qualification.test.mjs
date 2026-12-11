import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { guestCacheKey } from "../scripts/guest-cache-key.mjs";
import { BUILD_SOURCE_INPUTS } from "../server/guest/build-inputs.mjs";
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
  for (const workflow of [ci, guest, release, read(".github/workflows/disclosure-eval.yml")]) {
    const versions = [...workflow.matchAll(/node-version: '([^']+)'/g)];
    assert.ok(versions.length > 0);
    for (const match of versions) assert.equal(match[1], version);
  }
  const sh = read("install.sh");
  assert.match(sh, /node_is_supported "\$existing_node"/);
  assert.match(sh, /node_is_supported "\$bundled"/);
  const dockerfile = read("packaging/windows/wsl-runtime.Dockerfile");
  assert.doesNotMatch(dockerfile, /^FROM node:/m);
  assert.match(dockerfile, /^COPY node\.tar\.xz /m);
  assert.match(read("packaging/windows/build-wsl-runtime.sh"), /toolchain-pins\.json[\s\S]*sha256sum --check -[\s\S]*docker build/);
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

test("publication requires same-ref CI, production smoke checks and verified installer provenance", () => {
  assert.match(release, /qualify:[\s\S]*uses: \.\/\.github\/workflows\/ci\.yml\s+with:\s+release: .*startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.match(release, /publish:\s+needs: \[build-app, build-platform, qualify\]\s+if: .*needs\.qualify\.result == 'success'/);
  assert.match(release, /subject-path:[\s\S]*\/install\.sh[\s\S]*\/install\.ps1[\s\S]*\/release-manifest\.json/);
  assert.match(release, /commits\/\$tag.*\$GITHUB_SHA[\s\S]*gh release create[\s\S]*--verify-tag/);
  for (const check of ["npm audit --audit-level=high", "npm test", "smoke-production.mjs", "smoke-wsl-release.mjs", "smoke-guest.mjs"]) {
    assert.ok(ci.includes(check), check);
  }
  assert.match(ci, /UNSWITCH_CI_ALLOW_NO_HVF: .*inputs\.release && '0'/);
  const verdict = ci.split("\n  release-verdict:")[1];
  assert.match(verdict, /if: always\(\) && inputs\.release/);
  const required = verdict.match(/needs: \[([^\]]+)\]/)[1].split(", ");
  assert.deepEqual(required, ["secrets", "static-analysis", "guest-linux", "guest-macos", "test-linux-windows", "test-macos"]);
  const program = verdict.match(/node -e '([\s\S]+?)'/)[1];
  const result = results => spawnSync(process.execPath, ["-e", program], {
    env: { ...process.env, RESULTS: JSON.stringify(results) },
  }).status;
  const green = required.map(() => "success");
  assert.equal(result(green), 0);
  assert.equal(result(green.slice(1)), 1);
  for (const state of ["skipped", "failure", "cancelled"]) assert.equal(result([...green.slice(1), state]), 1);
});
