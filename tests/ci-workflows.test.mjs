import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { changedFiles, selectLanguages } from "../scripts/ci-codeql.mjs";
import { fileFilterSetup, importRuntime, runBounded } from "../scripts/ci-wsl.mjs";
import { LONG_POLICY_CHECKS, POLICY_PROOF_INPUTS, policyProofKey } from "../scripts/policy-proof-key.mjs";
import { checkPiTurn } from "../scripts/smoke-wsl-worker.mjs";

const workflow = name => parse(readFileSync(".github/workflows/" + name + ".yml", "utf8"));
const { jobs } = workflow("ci");
const commands = job => jobs[job].steps.map(step => step.run).filter(Boolean);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ci-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("PR and release verdict rejects each missing, skipped, failed or cancelled job", () => {
  const { verdict, ...required } = jobs;
  assert.equal(verdict.if, "always() && github.event_name != 'schedule'");
  assert.deepEqual(verdict.needs.toSorted(), Object.keys(required).sort());
  const [step] = verdict.steps;
  assert.equal(step.env.RESULTS, "${{ toJSON(needs) }}");
  assert.equal(step.shell, "node {0}");
  const green = Object.fromEntries(verdict.needs.map(name => [name, { result: "success" }]));
  const run = results => spawnSync(process.execPath, ["-e", step.run], {
    env: { ...process.env, RESULTS: JSON.stringify(results) },
  }).status;
  assert.equal(run(green), 0);
  for (const result of ["failure", "cancelled", "skipped"]) {
    assert.equal(run({ ...green, wsl: { result } }), 1);
  }
  for (const key of verdict.needs) {
    const incomplete = { ...green };
    delete incomplete[key];
    assert.equal(run(incomplete), 1, key);
  }
});

test("a PR cannot point the README at an unpublished release, and publication does not wait for that check", () => {
  const links = workflow("install-links");
  assert.deepEqual(links.permissions, { contents: "read" });
  // No path or branch filter: a required check that never reports would block unrelated PRs.
  assert.deepEqual(links.on, { pull_request: null });
  const [job] = Object.values(links.jobs);
  assert.equal(job.name, "README installs a public release");
  assert.equal(job.if, undefined);
  assert.equal(job.steps.at(-1).run, "node scripts/sync-installers.mjs --public");
  for (const name of ["ci", "release"]) {
    const steps = Object.values(workflow(name).jobs).flatMap(item => item.steps ?? []);
    assert.ok(!steps.some(step => step.run?.includes("--public")), name + " runs before the release is public");
  }
  // The release guide names the check people wait for.
  assert.ok(readFileSync("docs/release-signing.md", "utf8").includes("**" + job.name + "**"));
});

test("PR and release checks rebuild the shipped policy with locked dependencies and run the proofs", () => {
  const policy = commands("policy-verification").join("\n");
  assert.ok(jobs.verdict.needs.includes("policy-verification"));
  assert.match(jobs["policy-verification"]["runs-on"], /^macos-\d+$/);
  assert.match(policy, /host: aarch64-apple-darwin/);
  assert.match(policy, /rustup toolchain install \d+\.\d+\.\d+ .*--target wasm32-unknown-unknown/);
  const toolchain = readFileSync("rust/rust-toolchain.toml", "utf8");
  const ciRustVersion = policy.match(/rustup toolchain install (\d+\.\d+\.\d+)/)?.[1];
  assert.ok(ciRustVersion, "Expected pinned rustup version in ci.yml");
  assert.match(toolchain, new RegExp(`channel\\s*=\\s*"${ciRustVersion.replaceAll(".", "\\.")}"`));
  assert.match(toolchain, /wasm32-unknown-unknown/);
  assert.match(policy, /cargo fetch --manifest-path rust\/Cargo.toml --locked[\s\S]*npm run check:policy-kernel/);
  assert.match(policy, /check-decision-tables\.mjs --diff-base/);
  assert.match(policy, /npm run check:mutations/);
  assert.match(policy, /cargo install --locked cargo-mutants --version 27\.1\.0[\s\S]*npm run check:cargo-mutants/);
  assert.match(policy, /npm run check:formal/);
  assert.match(policy, /npm run verify:policy-kernel/);
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.match(scripts["check:arch"], /generate-policy-rules\.mjs --check/);
  assert.match(scripts["check:arch"], /generate-policy-bridge\.mjs --check/);
  assert.match(scripts.check, /check-policy-kernel-if-present\.mjs/);
  assert.match(scripts["check:policy-kernel"], /build-policy-kernel\.mjs --check/);
  assert.match(scripts["check:policy-kernel"], /check-decision-tables\.mjs --check/);
});

test("only a pull request or a push to main can skip the long policy checks, and only after the same inputs passed", () => {
  const { steps } = jobs["policy-verification"];
  const step = id => steps.find(item => item.id === id);
  const skippable = steps.filter(item => item.if === "steps.proof.outputs.passed != 'true'").map(item => item.run);
  assert.equal(skippable.length, LONG_POLICY_CHECKS.length);
  for (const name of LONG_POLICY_CHECKS) assert.ok(skippable.some(run => run.includes("npm run " + name)), name);
  for (const name of ["check:policy-kernel", "check:formal"]) {
    assert.equal(steps.find(item => item.run?.includes("npm run " + name)).if, undefined, name);
  }
  const evidence = steps.find(item => item.run === "node scripts/check-policy-evidence.mjs");
  assert.equal(evidence.if, "steps.proof.outputs.passed == 'true'");

  // These operators mean the same in a workflow expression and in JavaScript.
  const looks = (event_name, ref, { release, key = "a" } = {}) => runInNewContext(step("earlier").if,
    { github: { event_name, ref }, inputs: { release }, steps: { inputs: { outputs: { key } } } });
  assert.equal(looks("pull_request", "refs/pull/1/merge"), true);
  assert.equal(looks("push", "refs/heads/main"), true);
  for (const release of [true, false]) assert.equal(looks("push", "refs/tags/v1.0.0", { release }), false);
  assert.equal(looks("push", "refs/heads/main", { release: true }), false);
  for (const event of ["schedule", "workflow_dispatch", "merge_group"]) assert.equal(looks(event, "refs/heads/main"), false, event);
  assert.equal(looks("pull_request", "refs/pull/1/merge", { key: "" }), false);

  const lookup = step("earlier");
  const save = steps.at(-1);
  assert.match(save.uses, /^actions\/cache\/save@/);
  assert.deepEqual(save.with, lookup.with);
  assert.equal(lookup.with["restore-keys"], undefined);
  assert.equal(lookup.with.key, "policy-proof-v1-${{ steps.inputs.outputs.key }}");
  // Without a status function such as always(), the save waits for every earlier step to succeed.
  assert.equal(save.if, "steps.inputs.outputs.key != '' && steps.proof.outputs.passed != 'true'");
  for (const id of ["inputs", "earlier"]) assert.equal(step(id)["continue-on-error"], true);
});

test("the long policy checks run unless the recorded pass names these inputs", { skip: process.platform === "win32" }, t => {
  const root = fixture(t);
  const { run } = jobs["policy-verification"].steps.find(step => step.id === "proof");
  const key = "a".repeat(64);
  const skips = (env, marker) => {
    rmSync(join(root, "policy-proof.txt"), { force: true });
    if (marker !== undefined) writeFileSync(join(root, "policy-proof.txt"), marker);
    writeFileSync(join(root, "output"), "");
    const result = spawnSync("bash", ["-e", "-c", run], {
      env: { PATH: "/usr/bin:/bin", RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, "output"), GITHUB_STEP_SUMMARY: join(root, "summary"), ...env },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(join(root, "output"), "utf8") === "passed=true\n";
  };
  assert.equal(skips({ KEY: key, HIT: "true" }, key + "\n"), true);
  assert.equal(skips({ KEY: key, HIT: "false" }, key + "\n"), false);
  assert.equal(skips({ KEY: key, HIT: "" }), false);
  assert.equal(skips({ KEY: key, HIT: "true" }), false);
  assert.equal(skips({ KEY: key, HIT: "true" }, "b".repeat(64) + "\n"), false);
  assert.equal(skips({ KEY: "", HIT: "true" }, ""), false);
});

test("the policy input hash covers every script the long checks load", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const pending = LONG_POLICY_CHECKS.map(name => scripts[name].match(/^node (scripts\/\S+\.mjs)$/)[1]);
  const loaded = new Set();
  for (const file of pending) {
    if (loaded.has(file)) continue;
    loaded.add(file);
    for (const [, from] of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g)) {
      pending.push(posix.join(posix.dirname(file), from));
    }
  }
  assert.ok(loaded.size > LONG_POLICY_CHECKS.length);
  assert.deepEqual([...loaded].filter(file => !POLICY_PROOF_INPUTS.includes(file)), []);
});

test("the policy input hash changes with each input and is refused when it could miss one", t => {
  const root = fixture(t);
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const tracked = spawnSync("git", ["ls-files", "-z", "--", "package.json", ...POLICY_PROOF_INPUTS], { encoding: "utf8" })
    .stdout.split("\0").filter(Boolean);
  for (const file of tracked) cpSync(file, join(root, file), { recursive: true });
  git("init", "-q");
  git("add", "-A", "-f");
  const initial = policyProofKey(root);
  assert.match(initial, /^[a-f0-9]{64}$/);

  const withFile = (file, text, check) => {
    const target = join(root, file);
    const before = existsSync(target) ? readFileSync(target) : null;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text(before?.toString("utf8") ?? ""));
    git("add", "-f", file);
    check();
    if (before) writeFileSync(target, before);
    else rmSync(target);
    git("add", "-A", "-f");
    assert.equal(policyProofKey(root), initial, file);
  };
  const changes = (file, text) => withFile(file, text, () => assert.notEqual(policyProofKey(root), initial, file));
  const refuses = (file, text) => withFile(file, text, () => assert.throws(() => policyProofKey(root), /outside rust/, file));

  for (const input of POLICY_PROOF_INPUTS) changes(tracked.find(file => file === input || file.startsWith(input + "/")), text => text + "\n");
  for (const file of ["rust/.cargo/mutants.toml", "rust/policy-kernel/src/kani_proofs.rs", "rust/policy-kernel/src/host_rules.generated.rs",
    ".cargo/config.toml", "rust-toolchain.toml", ".npmrc"]) changes(file, text => text + "\n");
  changes("package.json", text => text.replace("check-cargo-mutants.mjs", "check-cargo-mutants.mjs --fast"));
  changes("package.json", text => text.replace('"check:mutations"', '"precheck:mutations": "true",\n    "check:mutations"'));
  // Other package.json changes, such as a dependency, do not affect these checks.
  withFile("package.json", text => text.replace('"scripts": {', '"scripts": {\n    "other": "true",'),
    () => assert.equal(policyProofKey(root), initial));

  refuses("rust/policy-kernel/src/lib.rs", text => text + '\nconst X: &str = include_str!("../../../shared/x.json");\n');
  refuses("rust/policy-kernel/src/lib.rs", text => text + '\ninclude!(concat!(env!("HOME"), "/x.rs"));\n');
  refuses("rust/policy-kernel/src/lib.rs", text => text + '\n#[cfg_attr(kani, path = "/tmp/x.rs")]\nmod x;\n');
  refuses("rust/policy-kernel/Cargo.toml", text => text + '\n[dependencies.x]\npath = "../../x"\n');
  refuses("rust/policy-kernel/build.rs", () => "fn main() {}\n");

  git("rm", "-q", "--cached", ".gitignore");
  assert.throws(() => policyProofKey(root), /Missing input \.gitignore/);
  git("add", "-A", "-f");
  const link = git("hash-object", "-w", "rust/Cargo.toml").trim();
  git("update-index", "--cacheinfo", "120000," + link + ",rust/Cargo.toml");
  assert.throws(() => policyProofKey(root), /not a regular committed file/);
});

test("protected checks retain full platform coverage and independent retry boundaries", () => {
  assert.equal(jobs.windows.name, "windows-latest");
  assert.equal(jobs.macos.name, "macos-latest");
  assert.equal(jobs["test-linux"].name, "ubuntu-24.04");
  assert.deepEqual(jobs.windows.needs, ["guest-linux", "test-windows", "wsl"]);
  assert.deepEqual(jobs.macos.needs, ["guest-macos", "test-macos", "package-macos"]);
  assert.equal(jobs["test-windows"].needs, undefined);
  assert.equal(jobs.wsl.needs, "guest-linux");
  for (const name of ["test-macos", "package-macos"]) {
    assert.equal(jobs[name].needs, "guest-macos");
    assert.ok(jobs[name].steps.some(step => step.uses === "./.github/actions/restore-macos"));
    assert.ok(
      jobs[name].steps.some(step =>
        step.env?.UNSWITCH_CI_ALLOW_NO_HVF?.includes("inputs.release && vars.UNSWITCH_RELEASE_MACOS_RUNNER && '0'"),
      ),
    );
  }
  for (const name of ["test-linux", "test-macos", "test-windows"]) {
    assert.ok(commands(name).includes("npm test"));
    assert.ok(commands(name).includes("node scripts/smoke-production.mjs"));
  }
  for (const name of ["test-linux", "test-macos", "wsl"]) {
    assert.ok(commands(name).some(cmd => cmd.endsWith("scripts/smoke-guest.mjs")));
  }
  assert.ok(commands("static-analysis").includes("npm audit --audit-level=high"));
  assert.ok(commands("package-macos").some(cmd => cmd.includes("codesign --verify")));
  assert.ok(jobs.wsl.steps.some(step => step.if === "inputs.release" && step.run?.endsWith("scripts/smoke-wsl-release.mjs")));
});

test("the WSL release check uses the installer compiler setup before building and loading the sandbox", () => {
  const installer = readFileSync("install.ps1", "utf8");
  const setup = fileFilterSetup(installer);
  assert.equal(fileFilterSetup(installer.replace(/\r?\n/g, "\r\n")), setup);
  assert.match(setup, /^set -eu\n/);
  assert.match(setup, /node_api\.h/);
  assert.match(setup, /gcc libc6-dev linux-libc-dev/);
  assert.throws(() => fileFilterSetup(""), /Missing WSL file filter setup/);
  const smoke = readFileSync("scripts/smoke-wsl-release.mjs", "utf8");
  assert.match(smoke, /fileFilterSetup\(readFileSync\("install\.ps1"[\s\S]*input: setup[\s\S]*npm ci --omit=dev[\s\S]*require\("\.\/server\/files\/build\/file-filter\.node"\)/);
});

test("WSL runs a complete synthetic Pi turn on PRs and releases and fails on early shutdown", async () => {
  const step = jobs.wsl.steps.find(step => step.run === "node scripts/smoke-wsl-worker.mjs");
  assert.ok(step && !step.if && step["timeout-minutes"] > 0);
  const verify = jobs.wsl.steps.findIndex(item => item.run === "node scripts/ci-wsl.mjs verify");
  assert.ok(verify >= 0 && jobs.wsl.steps.indexOf(step) > verify);
  const worker = lines => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.end(lines.join("\n") + "\n");
    stderr.end();
    return { stdin, stdout, stderr, exitCode: 0, shutdownComplete: Promise.resolve() };
  };
  const frames = ["UNSWITCH-GUEST/1", 'P{"op":"user"}', 'P{"op":"generate"}', 'P{"op":"done"}'];
  const child = worker(frames);
  await checkPiTurn(child);
  const [open, start, reply] = child.stdin.read().toString().trim().split("\n");
  assert.equal(open, "P+");
  assert.equal(start[0], "P");
  assert.equal(reply[0], "P");
  assert.equal(JSON.parse(start.slice(1)).op, "start");
  assert.equal(JSON.parse(reply.slice(1)).op, "reply");
  await assert.rejects(checkPiTurn(worker(frames.slice(0, -1))), assert.AssertionError);
});

test("CodeQL covers both sides of renames and defaults to all languages on ambiguous input", () => {
  const select = paths => selectLanguages(paths).map(item => item.language);
  const base = ["actions", "javascript-typescript"];
  assert.deepEqual(select(["src/main.tsx", "README.md"]), base);
  const renamed = changedFiles("a".repeat(40), "b".repeat(40), (_, args) => {
    assert.ok(args.includes("--no-renames") && args.includes("-z"));
    return "old.swift\0new\nname.cs\0";
  });
  assert.deepEqual(select(renamed), [...base, "csharp", "swift"]);
  assert.deepEqual(select(["server/file.h", "worker.py"]), [...base, "c-cpp", "python"]);
  const missing = changedFiles("a".repeat(40), "b".repeat(40), () => { throw new Error("no merge base"); });
  for (const paths of [missing, [], ["package-lock.json"], ["packaging/mac/build.sh"], ["Package.swift"],
    [".github/codeql/codeql-config.yml"], ["unknown.extension"]]) {
    assert.equal(select(paths).length, 6);
  }
});

test("WSL deadlines reject a stuck child and propagate unsuccessful exits", async () => {
  await assert.rejects(runBounded(process.execPath, ["-e", "setInterval(() => {}, 1000)"], 100), /timed out/);
  await assert.rejects(runBounded(process.execPath, ["-e", "process.exit(7)"], 5000), /failed \(7\)/);
  assert.equal(await runBounded(process.execPath, ["-p", "42"], 5000), "42\n");
});

test("WSL verifies the archive first, bounds cleanup and retries once with fresh storage", async t => {
  const root = fixture(t);
  mkdirSync(join(root, "unswitch-guest"));
  const archive = join(root, "unswitch-guest", "unswitch-wsl-x64.tar.gz");
  writeFileSync(archive, "fixture");
  writeFileSync(archive + ".sha256", "a".repeat(64));
  await assert.rejects(importRuntime(root, () => assert.fail("unverified import")), /digest mismatch/);
  writeFileSync(archive + ".sha256", createHash("sha256").update("fixture").digest("hex") + "  archive");
  const calls = [];
  await importRuntime(root, async (args, ms) => {
    calls.push({ args, ms });
    if (calls.length < 4) throw new Error("simulated failure");
  });
  assert.deepEqual(calls.map(({ args, ms }) => [args[0], ms]),
    [["--import", 90000], ["--unregister", 10000], ["--shutdown", 10000], ["--import", 90000]]);
  assert.notEqual(calls[0].args[2], calls[3].args[2]);
  let attempts = 0;
  await assert.rejects(importRuntime(root, async () => { attempts++; throw new Error("persistent failure"); }), /persistent/);
  assert.equal(attempts, 4);
});

test("only main can save disclosure weights and changes to the pin trigger qualification", () => {
  const doc = workflow("disclosure-eval");
  for (const event of ["pull_request", "push"]) assert.ok(doc.on[event].paths.includes("shared/local-model-pins.json"));
  const steps = doc.jobs.qualify.steps;
  const restore = steps.find(step => step.id === "weights");
  assert.ok(restore.with.key.includes("steps.model.outputs.sha256"));
  const save = steps.find(step => step.with?.path === restore.with.path && step !== restore);
  assert.match(save.if, /github.ref == 'refs\/heads\/main'/);
  assert.equal(save.with.key, "${{ steps.weights.outputs.cache-primary-key }}");
});

test("cache cleanup excludes branch refs, open PRs and unrelated caches", { skip: process.platform === "win32" }, t => {
  const cleanup = workflow("cache-cleanup");
  assert.deepEqual(Object.keys(cleanup.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.equal(cleanup.jobs.cleanup.if, "github.ref == 'refs/heads/main'");
  const root = fixture(t);
  const [step] = cleanup.jobs.cleanup.steps;
  const gh = `
    gh() {
      case "$1 $2" in
        "api --paginate") printf 'refs/heads/main\\t1\\nrefs/pull/1/merge\\t2\\nrefs/pull/2/merge\\t3\\nrefs/pull/2/head\\t4\\n' ;;
        "api repos/example/repo/pulls/1") echo open ;;
        "api repos/example/repo/pulls/2") echo closed ;;
        "api --method") echo "$3 $4" ;;
        *) exit 7 ;;
      esac
    }
  `;
  const result = spawnSync("bash", ["-c", gh + step.run], {
    env: { PATH: "/usr/bin:/bin", GITHUB_REPOSITORY: "example/repo", RUNNER_TEMP: root }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split("\n").filter(line => line.startsWith("DELETE")), ["DELETE repos/example/repo/actions/caches/3"]);
});
