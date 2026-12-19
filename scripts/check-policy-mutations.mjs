// Curated regressions run in a disposable Rust workspace. Compilation errors,
// missing tests and unrelated test failures never count as detection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const grant = "connector_access::tests::sensitive_sendmail_requires_exact_target";
const folders = "host_permissions::tests::preserves_nested_ro_fence_and_legacy_defaults";
const mutations = [
  ...["accounts", "policy", "target", "action", "disclosure", "schedule", "mode"].map(field =>
    ["authorization::exact_snapshot", "approved." + field + " == live." + field, "true"]),
  ["authorization::exact_snapshot", "now < expires", "now <= expires"],
  ["authorization::incomplete_snapshot", "complete && current(", "current("],
  [grant, "a.connected_at == b.connected_at", "true"],
  [grant, "a.sensitive_target == b.sensitive_target", "true"],
  [folders, "if restricts_parent && !already_present", "if false && restricts_parent && !already_present"],
  [folders, "if !blocked.contains(item)", "if blocked.contains(item)"],
  ["permission_commit::tests::fail_closed_dispositions", "if spec.has_restriction", "if false && spec.has_restriction"],
];

const cwd = mkdtempSync(join(tmpdir(), "unswitch-mutation-"));
function run(test) {
  const result = spawnSync("cargo", ["test", "--locked", "--offline", "--lib", ...(test ? [test, "--", "--exact"] : [])],
    { cwd, encoding: "utf8", timeout: 120000, env: { ...process.env, CARGO_TARGET_DIR: join(cwd, "target") } });
  if (result.error) throw result.error;
  if (test && result.status === 101 && result.stdout.includes("test " + test + " ... FAILED") &&
      result.stdout.includes("assertion")) return;
  if (!test && result.status === 0) return;
  throw new Error("Unexpected mutation result for " + (test ?? "baseline") + "\n" + result.stdout + result.stderr);
}

try {
  for (const item of ["Cargo.toml", "Cargo.lock", "policy-kernel"]) {
    cpSync(join("rust", item), join(cwd, item), { recursive: true });
  }
  run();
  for (const [test, from, to] of mutations) {
    const file = join(cwd, "policy-kernel/src", test.split("::")[0] + ".rs");
    const source = readFileSync(file, "utf8");
    assert.equal(source.split(from).length, 2, "Mutation must match exactly once " + from);
    writeFileSync(file, source.replace(from, to));
    run(test);
    writeFileSync(file, source);
    console.log("Detected regression in", test, from);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
