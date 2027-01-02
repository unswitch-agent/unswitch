import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { changedFiles, selectLanguages } from "../scripts/ci-codeql.mjs";
import { BROWSER_INPUTS, MAC_INPUTS, approvalFiles, macFiles } from "../scripts/ci-pull-request.mjs";
import { APPROVAL_INPUTS } from "../scripts/check-authorization-mutations.mjs";
import { fileFilterSetup, importRuntime, runBounded } from "../scripts/ci-wsl.mjs";
import { passingRun } from "../scripts/ci-tested-tree.mjs";
import { LONG_POLICY_CHECKS, POLICY_PROOF_INPUTS, policyProofKey } from "../scripts/policy-proof-key.mjs";
import { REQUIRED_TESTS } from "../scripts/required-tests.mjs";
import { shardFiles } from "../scripts/run-tests.mjs";
import { importImage, launcherForContainer } from "../scripts/smoke-wsl-image.mjs";
import { checkPiTurn } from "../scripts/smoke-wsl-worker.mjs";

const workflow = name => parse(readFileSync(".github/workflows/" + name + ".yml", "utf8"));
const { jobs } = workflow("ci");
const commands = job => jobs[job].steps.map(step => step.run).filter(Boolean);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ci-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** An empty Git repository, with helpers to run Git and to commit files. */
function repository(t) {
  const root = fixture(t);
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = files => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { root, git, commit };
}
/** Runs a CI script against a local GitHub API that answers `reply(url)`, and returns its exit code and output. */
async function runCiScript(t, script, { cwd, env, reply }) {
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer fixture-token");
    const body = reply(req.url);
    res.writeHead(body ? 200 : 403, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const files = fixture(t);
  writeFileSync(join(files, "output"), "");
  const child = spawn(process.execPath, [join(process.cwd(), script)], { cwd, stdio: "ignore", env: { ...process.env,
    GITHUB_API_URL: "http://127.0.0.1:" + server.address().port, GITHUB_REPOSITORY: "example/repo", GITHUB_REPOSITORY_ID: "7",
    GITHUB_TOKEN: "fixture-token", GITHUB_OUTPUT: join(files, "output"), GITHUB_STEP_SUMMARY: join(files, "summary"), ...env } });
  const [code] = await once(child, "exit");
  server.close();
  return [code, readFileSync(join(files, "output"), "utf8")];
}
// The operators in these conditions mean the same in a workflow expression and in JavaScript.
const evaluate = (condition, context) => runInNewContext(condition, context);
const MAC_JOBS = ["guest-macos", "test-macos", "package-macos", "policy-verification"];

test("PR and release verdict rejects each missing, skipped, failed or cancelled job", () => {
  const { verdict, ...required } = jobs;
  assert.equal(verdict.if, "always() && github.event_name != 'schedule'");
  assert.deepEqual(verdict.needs.toSorted(), Object.keys(required).sort());
  const [step] = verdict.steps;
  assert.deepEqual(step.env, { RESULTS: "${{ toJSON(needs) }}", EVENT: "${{ github.event_name }}" });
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

test("jobs are left out only after a pass on the same files, or for the merge queue to run", () => {
  const leftOut = (event_name, outputs) => Object.keys(jobs).filter(name => {
    const { if: condition } = jobs[name];
    return condition && !condition.startsWith("always()") &&
      !evaluate(condition, { github: { event_name }, needs: { earlier: { outputs } } });
  }).sort();
  const sorted = names => names.toSorted();
  for (const event of ["pull_request", "merge_group", "push", "workflow_dispatch"]) {
    for (const value of [undefined, "", "false"]) {
      assert.deepEqual(leftOut(event, { linux_passed: value, windows_passed: value, macos_passed: value, defer_mac: value, defer_browser: value }), [], event);
    }
    // On main the browser job still runs, because it fills the cache that pull requests and the queue read.
    assert.deepEqual(leftOut(event, { linux_passed: "true" }), event === "merge_group" ? ["browser-linux", "test-linux"] : ["test-linux"], event);
    assert.deepEqual(leftOut(event, { defer_browser: "true" }), event === "pull_request" ? ["browser-linux"] : [], event);
    assert.deepEqual(leftOut(event, { defer_approval_check: "true" }), event === "pull_request" ? ["approval-regressions"] : [], event);
    assert.deepEqual(leftOut(event, { windows_passed: "true" }), ["test-windows"]);
  }
  assert.deepEqual(leftOut("pull_request", { defer_mac: "true" }), sorted(MAC_JOBS));
  for (const event of ["merge_group", "push", "workflow_dispatch"]) assert.deepEqual(leftOut(event, { defer_mac: "true" }), [], event);
  assert.deepEqual(leftOut("merge_group", { macos_passed: "true" }), sorted(MAC_JOBS));
  // On main the others still run, because they fill the caches that pull requests and the queue read.
  assert.deepEqual(leftOut("push", { macos_passed: "true" }), ["test-macos"]);
  for (const name of ["test-linux", "browser-linux", "test-windows", "approval-regressions", ...MAC_JOBS]) assert.ok([jobs[name].needs].flat().includes("earlier"), name);
  // The scheduled run refreshes these, so the job they wait for must run then too.
  assert.equal(jobs.earlier.if, undefined);
  for (const name of ["guest-linux", "guest-macos", "wsl-arm", "browser-linux", "policy-verification"]) assert.ok(!leftOut("schedule", {}).includes(name), name);

  const step = id => jobs.earlier.steps.find(item => item.id === id);
  const looks = (event_name, ref, release) => evaluate(step("lookup").if, { github: { event_name, ref }, inputs: { release } });
  assert.equal(looks("push", "refs/heads/main"), true);
  assert.equal(looks("merge_group", "refs/heads/gh-readonly-queue/main/pr-1-abc"), true);
  assert.equal(looks("push", "refs/heads/main", true), false);
  assert.equal(looks("push", "refs/tags/v1.0.0", true), false);
  for (const event of ["pull_request", "workflow_dispatch", "schedule"]) assert.equal(looks(event, "refs/heads/main"), false, event);
  // Only a pull request leaves jobs to the queue.
  assert.equal(step("queue").if, "github.event_name == 'pull_request'");
  for (const id of ["lookup", "queue"]) assert.equal(step(id)["continue-on-error"], true);
  assert.match(step("files").run, /git rev-parse 'HEAD\^\{tree\}'/);
  // Compares a pull request with the first parent of the merge commit under test.
  assert.equal(jobs.earlier.steps[0].with["fetch-depth"], 2);
  assert.deepEqual(jobs.earlier.outputs, { tree: "${{ steps.files.outputs.tree }}",
    ...Object.fromEntries(["defer_mac", "defer_approval_check", "defer_browser", "tests"].map(name => [name, "${{ steps.queue.outputs." + name + " }}"])),
    ...Object.fromEntries(["linux", "windows", "macos"].map(name => [name + "_passed", "${{ steps.lookup.outputs." + name + "_passed }}"])) });

  const [check] = jobs.verdict.steps;
  const verdict = (EVENT, outputs, skipped, result = "skipped") => spawnSync(process.execPath, ["-e", check.run], { env: { ...process.env, EVENT,
    RESULTS: JSON.stringify(Object.fromEntries(jobs.verdict.needs.map(name =>
      [name, { result: skipped.includes(name) ? result : "success", outputs: name === "earlier" ? outputs : {} }]))) } }).status;
  for (const [event, outputs] of [["push", { linux_passed: "true" }], ["merge_group", { linux_passed: "true" }], ["pull_request", { defer_browser: "true" }], ["push", { windows_passed: "true" }], ["push", { macos_passed: "true" }],
    ["merge_group", { macos_passed: "true" }], ["pull_request", { defer_mac: "true" }], ["pull_request", { defer_approval_check: "true" }]]) {
    const skipped = leftOut(event, outputs);
    assert.equal(verdict(event, outputs, skipped), 0, event + JSON.stringify(outputs));
    assert.equal(verdict(event, outputs, skipped, "failure"), 1);
    assert.equal(verdict(event, outputs, [...skipped, "wsl"]), 1);
    assert.equal(verdict(event, {}, skipped), 1);
  }
  assert.equal(verdict("push", { macos_passed: "true" }, MAC_JOBS), 1);
  for (const event of ["merge_group", "push"]) {
    assert.equal(verdict(event, { defer_mac: "true" }, MAC_JOBS), 1, event);
    assert.equal(verdict(event, { defer_approval_check: "true" }, ["approval-regressions"]), 1, event);
    assert.equal(verdict(event, { defer_browser: "true" }, ["browser-linux"]), 1, event);
  }
});

test("the protected platform checks fail unless their tests passed now or before, or the queue will run them", { skip: process.platform === "win32" }, t => {
  const summary = join(fixture(t), "summary");
  const check = (name, env) => {
    const [step] = jobs[name].steps;
    assert.deepEqual(Object.keys(env).filter(key => !(key in step.env)), []);
    return spawnSync("bash", ["-e", "-c", step.run], { env: { PATH: "/usr/bin:/bin", GITHUB_STEP_SUMMARY: summary,
      ...Object.fromEntries(Object.keys(step.env).map(key => [key, ""])), ...env } }).status;
  };
  for (const [name, others] of [["linux", ["BUILD", "APPROVALS", "BROWSER"]], ["windows", ["BUILD", "RUNTIME", "ARM_RUNTIME"]], ["macos", ["BUILD", "PACKAGE", "POLICY"]]]) {
    assert.equal(jobs[name].steps[0].env.PASSED, "${{ needs.earlier.outputs." + name + "_passed }}");
    const green = Object.fromEntries(others.map(key => [key, "success"]));
    assert.equal(check(name, { ...green, TESTS: "success" }), 0);
    assert.equal(check(name, { ...green, TESTS: "skipped", PASSED: "true" }), 0);
    for (const TESTS of ["skipped", "failure", "cancelled"]) assert.notEqual(check(name, { ...green, TESTS }), 0, name + " " + TESTS);
    for (const TESTS of ["failure", "cancelled"]) assert.notEqual(check(name, { ...green, TESTS, PASSED: "true" }), 0, name + " " + TESTS);
    for (const key of others) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        assert.notEqual(check(name, { ...green, TESTS: "success", [key]: result }), 0, name + " " + key + " " + result);
      }
    }
  }
  assert.equal(jobs.linux.steps[0].env.DEFERRED, "${{ needs.earlier.outputs.defer_approval_check }}");
  for (const [APPROVALS, DEFERRED, status] of [["skipped", "true", 0], ["skipped", "", 1], ["failure", "true", 1], ["cancelled", "true", 1]]) {
    assert.equal(check("linux", { BUILD: "success", TESTS: "success", BROWSER: "success", APPROVALS, DEFERRED }), status, APPROVALS + DEFERRED);
  }
  assert.equal(jobs.linux.steps[0].env.BROWSER_DEFERRED, "${{ needs.earlier.outputs.defer_browser }}");
  for (const [BROWSER, outputs, status] of [["skipped", { BROWSER_DEFERRED: "true" }, 0], ["skipped", { PASSED: "true" }, 0], ["skipped", { DEFERRED: "true" }, 1],
    ["failure", { BROWSER_DEFERRED: "true", PASSED: "true" }, 1], ["cancelled", { BROWSER_DEFERRED: "true", PASSED: "true" }, 1]]) {
    assert.equal(check("linux", { BUILD: "success", TESTS: "success", APPROVALS: "success", BROWSER, ...outputs }), status, BROWSER + JSON.stringify(outputs));
  }
  const skipped = { BUILD: "skipped", TESTS: "skipped", PACKAGE: "skipped", POLICY: "skipped" };
  assert.equal(jobs.macos.steps[0].env.DEFERRED, "${{ needs.earlier.outputs.defer_mac }}");
  assert.notEqual(check("macos", skipped), 0);
  assert.equal(check("macos", { ...skipped, DEFERRED: "true" }), 0);
  assert.equal(check("macos", { ...skipped, PASSED: "true" }), 0);
  // A Mac job that failed or was cancelled is never taken for one that the queue will run.
  for (const key of Object.keys(skipped)) {
    for (const result of ["failure", "cancelled"]) assert.notEqual(check("macos", { ...skipped, [key]: result, DEFERRED: "true", PASSED: "true" }), 0, key);
  }
});

test("each protected platform check records its own pass before it reports, and never one that left something to the queue", () => {
  for (const name of ["linux", "windows", "macos"]) {
    const [, write, save, ...rest] = jobs[name].steps;
    assert.deepEqual(rest, []);
    assert.equal(save.with.name, "ci-passed-" + name + "-${{ needs.earlier.outputs.tree }}");
    // Without a status function such as always(), both wait for the check above them to succeed.
    for (const { if: condition } of [write, save]) {
      const records = (event_name, outputs = {}) => evaluate(condition, { github: { event_name }, needs: { earlier: { outputs } } });
      for (const event of ["pull_request", "merge_group"]) assert.equal(records(event), true, name + " " + event);
      for (const event of ["push", "workflow_dispatch"]) assert.equal(records(event), false, name + " " + event);
      assert.equal(records("pull_request", { defer_mac: "true" }), name !== "macos");
      // Linux and Windows ran only some of their tests then, so the queue must not take it for a pass. macOS never does that.
      assert.equal(records("pull_request", { tests: "a.test.ts" }), name === "macos");
    }
  }
  assert.equal(jobs.verdict.steps.length, 1);
});

test("the merge queue runs every workflow that reports a protected check", () => {
  // The queue waits for a check that never reports until it times out, and nothing merges.
  for (const name of ["ci", "install-links"]) assert.ok("merge_group" in workflow(name).on, name);
  // Nobody is watching when the queue merges, so a check outside the protected ones must be part of one.
  assert.ok(jobs.macos.needs.includes("policy-verification"));
  for (const name of ["wsl", "wsl-arm"]) assert.ok(jobs.windows.needs.includes(name), name);
  for (const name of ["approval-regressions", "browser-linux"]) assert.ok(jobs.linux.needs.includes(name), name);
});

test("only a pull request or queue run of this repository counts as an earlier pass", async () => {
  const good = { path: ".github/workflows/ci.yml", event: "pull_request", html_url: "https://example.test/run" };
  const find = (run, artifact) => passingRun({ artifact: "ci-passed-linux-abc", repositoryId: 7, api: async path => {
    if (path === "actions/runs/5") return { ...good, ...run };
    assert.equal(path, "actions/artifacts?per_page=100&name=ci-passed-linux-abc");
    return { artifacts: artifact === null ? [] : [{ expired: false, workflow_run: { id: 5, head_repository_id: 7 }, ...artifact }] };
  } });
  assert.equal((await find()).html_url, good.html_url);
  assert.equal((await find({ event: "merge_group" })).html_url, good.html_url);
  for (const run of [{ event: "push" }, { event: "workflow_dispatch" }, { path: ".github/workflows/other.yml" }]) {
    assert.equal(await find(run), undefined, JSON.stringify(run));
  }
  for (const artifact of [null, { expired: true }, { workflow_run: { id: 5, head_repository_id: 8 } }, { workflow_run: null }]) {
    assert.equal(await find({}, artifact), undefined, JSON.stringify(artifact));
  }
});

test("the queue and main skip what passed on their files, and main runs every test after a lockfile change", { skip: process.platform === "win32" }, async t => {
  const { root, git, commit } = repository(t);
  git("remote", "add", "origin", root);
  const first = commit({ "package-lock.json": "{}" });
  const second = commit({ "app.txt": "new code" });
  const tree = git("rev-parse", "HEAD^{tree}");
  const lookup = (GITHUB_EVENT_NAME, BEFORE, { TREE = tree, passed = ["linux", "windows", "macos"], down = false } = {}) =>
    runCiScript(t, "scripts/ci-tested-tree.mjs", { cwd: root, env: { GITHUB_EVENT_NAME, BEFORE, TREE }, reply: url => {
      if (down) return undefined;
      if (url === "/repos/example/repo/actions/runs/5") return { path: ".github/workflows/ci.yml", event: "merge_group", html_url: "https://example.test/run" };
      const known = passed.some(name => url === "/repos/example/repo/actions/artifacts?per_page=100&name=ci-passed-" + name + "-" + tree);
      return { artifacts: known ? [{ expired: false, workflow_run: { id: 5, head_repository_id: 7 } }] : [] };
    } });
  const all = "linux_passed=true\nwindows_passed=true\nmacos_passed=true\n";
  assert.deepEqual(await lookup("push", first), [0, all]);
  assert.deepEqual(await lookup("merge_group", ""), [0, all]);
  // A pull request that left the Mac jobs to the queue records only the other two.
  assert.deepEqual(await lookup("merge_group", "", { passed: ["linux", "windows"] }), [0, "linux_passed=true\nwindows_passed=true\n"]);
  assert.deepEqual(await lookup("push", first, { TREE: "f".repeat(40) }), [0, ""]);
  assert.deepEqual(await lookup("push", first, { down: true }), [1, ""]);
  assert.deepEqual(await lookup("push", "0".repeat(40)), [1, ""]);
  commit({ "package-lock.json": '{"changed":true}' });
  assert.deepEqual(await lookup("push", second), [0, ""]);
  assert.deepEqual(await lookup("merge_group", ""), [0, all]);
});

test("a change needs a Mac when it touches native code, a Mac job's inputs or a function that names macOS", { skip: process.platform === "win32" }, t => {
  for (const input of MAC_INPUTS) assert.ok(existsSync(input), input);
  const { root, commit } = repository(t);
  const code = (a, b) => `export function onMac() {\n  const x = ${a};\n${"  step();\n".repeat(20)}  return process.platform === "darwin" && x;\n}\n` +
    `\nexport function elsewhere() {\n${"  step();\n".repeat(20)}  return ${b};\n}\n`;
  let before = commit({ "server/app.ts": code(1, 1), "tests/old.test.mjs": "// darwin\n", "tests/helper.swift": "let a = 1\n" });
  const needs = files => {
    const after = commit(files);
    const found = macFiles(before, after, root);
    before = after;
    return found;
  };
  // The platform is named 20 lines away from the change, in the same function or in another one.
  assert.deepEqual(needs({ "server/app.ts": code(2, 1) }), ["server/app.ts"]);
  assert.deepEqual(needs({ "server/app.ts": code(2, 2) }), []);
  assert.deepEqual(needs({ "src/page.tsx": "export {};\n", "server/plain.ts": "export {};\n", "public/a b.bin": "\0" }), []);
  assert.deepEqual(needs({ "packaging/mac/x.sh": "a\n", "rust/lib.rs": "a\n", "formal/quint/x.qnt": "a\n", ".github/workflows/ci.yml": "a\n",
    "tests/helper.swift": "let a = 2\n", "packaging/macos.txt": "a\n" }),
  [".github/workflows/ci.yml", "formal/quint/x.qnt", "packaging/mac/x.sh", "rust/lib.rs", "tests/helper.swift"]);
  // The queue covers these: a new package version, and text that no Mac job of ci.yml reads.
  assert.deepEqual(needs({ "package-lock.json": '{"os":["darwin"]}', "docs/x.md": "darwin", "packaging/mac/README.md": "a",
    ".github/workflows/release.yml": "darwin" }), []);
  rmSync(join(root, "tests/old.test.mjs"));
  assert.deepEqual(needs({}), ["tests/old.test.mjs"]);
});

test("the approval regression check runs for every file it plants a fault in or relies on", () => {
  for (const file of APPROVAL_INPUTS) assert.ok(existsSync(file), file);
  const source = readFileSync("scripts/check-authorization-mutations.mjs", "utf8");
  for (const [, file] of source.matchAll(/"((?:server|shared|plugins|src|tests)\/[^"*]+\.(?:ts|tsx|mjs))"/g)) assert.ok(APPROVAL_INPUTS.includes(file), file);
  for (const { runtime } of JSON.parse(readFileSync("formal/invariants.json", "utf8")).models) assert.ok(!runtime || APPROVAL_INPUTS.includes(runtime), runtime);
});

test("a pull request leaves jobs to the queue only when its branch has one and the change cannot affect them", { skip: process.platform === "win32" }, async t => {
  const { root, git, commit } = repository(t);
  commit({ "app.ts": "1\n", "browser.ts": "1\n", "server/engine/session.ts": "1\n", "tests/app.test.mjs": 'import "../app.ts";\n', "tests/other.test.mjs": 'import "../server/engine/session.ts";\n',
    "tests/browser-launcher.test.ts": 'import "../browser.ts";\n', "tests/lists.test.mjs": 'import "../scripts/required-tests.mjs";\n', "scripts/required-tests.mjs": "1\n" });
  const main = git("rev-parse", "--abbrev-ref", "HEAD");
  const merge = files => {
    git("checkout", "-q", "-B", "change", main);
    commit(files);
    git("checkout", "-q", main);
    git("merge", "-q", "--no-ff", "-m", "fixture", "change");
  };
  const decide = rules => runCiScript(t, "scripts/ci-pull-request.mjs", { cwd: root, env: { GITHUB_BASE_REF: "release/next" },
    reply: url => url === "/repos/example/repo/rules/branches/release%2Fnext" ? rules : undefined });
  const queue = [{ type: "deletion" }, { type: "merge_queue" }];
  assert.deepEqual(await decide(queue), [1, ""]); // Not a merge commit.
  merge({ "app.ts": "2\n" });
  assert.deepEqual(await decide(queue), [0, "defer_mac=true\ndefer_approval_check=true\ntests=app.test.mjs\ndefer_browser=true\n"]);
  assert.deepEqual(await decide([{ type: "deletion" }]), [0, ""]);
  assert.deepEqual(await decide(undefined), [1, ""]);
  merge({ "app.ts": "3\n", "packaging/mac/build.sh": "a\n" });
  assert.deepEqual(await decide(queue), [0, "defer_approval_check=true\n"]);
  merge({ "app.ts": "4\n", "server/engine/session.ts": "a\n" });
  assert.deepEqual(await decide(queue), [0, "defer_mac=true\ntests=app.test.mjs other.test.mjs\ndefer_browser=true\n"]);
  assert.deepEqual(approvalFiles("HEAD^1", "HEAD", root), ["server/engine/session.ts"]);
  // The browser session runs when one of its tests could change, or something that the job itself uses.
  merge({ "browser.ts": "2\n" });
  assert.deepEqual(await decide(queue), [0, "defer_mac=true\ndefer_approval_check=true\ntests=browser-launcher.test.ts\n"]);
  merge({ "scripts/required-tests.mjs": "2\n" });
  assert.deepEqual(await decide(queue), [0, "defer_mac=true\ndefer_approval_check=true\ntests=lists.test.mjs\n"]);
  merge({ "docs/guide.md": "a\n" });
  assert.deepEqual(await decide(queue), [0, "defer_mac=true\ndefer_approval_check=true\n"]);
});

test("a release grants CI every permission its jobs ask for", () => {
  // GitHub refuses to start the release workflow otherwise, and only a real tag would show it.
  const { jobs: { qualify } } = workflow("release");
  for (const [name, job] of Object.entries(jobs)) {
    for (const [scope, level] of Object.entries(job.permissions ?? {})) {
      assert.equal(level, "read", name);
      assert.equal(qualify.permissions[scope], "read", name + " needs " + scope);
    }
  }
});

test("releases build and require the complete ARM64 Windows runtime", { skip: process.platform === "win32" }, t => {
  const release = workflow("release");
  assert.ok(release.jobs["build-platform"].strategy.matrix.include.some(
    item => item.os === "ubuntu-24.04-arm" && item.plat === "linux" && item.arch === "arm64",
  ));
  const step = release.jobs.publish.steps.find(item => item.name === "Generate release-manifest.json and SHA256SUMS.txt");
  const root = fixture(t);
  for (const name of ["install.sh", "install.ps1"]) cpSync(name, join(root, name));
  const files = ["app-v1.2.3", "guest-darwin-arm64", "guest-linux-x64", "guest-linux-arm64",
    "helpers-darwin-arm64", "helpers-linux-x64", "helpers-linux-arm64", "qemu-darwin-arm64",
    "wsl-x64", "wsl-arm64", "cuda-linux-x64"].map(part => `unswitch-${part}.tar.gz`);
  for (const file of files) writeFileSync(join(root, file), file);
  for (const arch of ["x64", "arm64"]) {
    const file = `unswitch-wsl-${arch}.tar.gz`;
    writeFileSync(join(root, file + ".sha256"), createHash("sha256").update(file).digest("hex") + "  " + file + "\n");
  }
  const run = () => spawnSync("bash", ["-e", "-c", step.run], { cwd: root, encoding: "utf8",
    env: { ...process.env, GITHUB_WORKSPACE: process.cwd(), GITHUB_REF_NAME: "v1.2.3", REPO_SLUG: "example/repo" } });
  for (const file of ["unswitch-guest-linux-arm64.tar.gz", "unswitch-helpers-linux-arm64.tar.gz", "unswitch-wsl-arm64.tar.gz"]) {
    rmSync(join(root, file));
    assert.notEqual(run().status, 0, file);
    writeFileSync(join(root, file), file);
  }
  writeFileSync(join(root, "unswitch-wsl-arm64.tar.gz"), "corrupt");
  assert.notEqual(run().status, 0, "corrupt ARM64 WSL archive");
  writeFileSync(join(root, "unswitch-wsl-arm64.tar.gz"), "unswitch-wsl-arm64.tar.gz");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(root, "release-manifest.json"), "utf8"));
  for (const key of ["guest-linux-arm64", "helpers-linux-arm64", "wsl-arm64"]) {
    assert.equal(manifest.assets[key].file, `unswitch-${key}.tar.gz`);
    assert.equal(manifest.assets[key].sha256, createHash("sha256").update(manifest.assets[key].file).digest("hex"));
  }
});

test("the release page shows the written notes of its version and lists changes since the previous one", { skip: process.platform === "win32" }, t => {
  const step = workflow("release").jobs.publish.steps.find(item => item.name?.startsWith("Create GitHub Release"));
  const root = fixture(t);
  // Stands in for `gh`: it answers the commit of the tag and keeps the arguments and notes of a new release.
  writeFileSync(join(root, "gh"), `#!/bin/sh
if [ "$1" = api ]; then echo fixture-sha; exit; fi
printf '%s\\n' "$@" > "$RUNNER_TEMP/arguments"
`, { mode: 0o755 });
  const publish = (tag, notes) => {
    rmSync(join(root, "arguments"), { force: true });
    writeFileSync(join(root, "RELEASE_NOTES.md"), notes);
    const result = spawnSync("bash", ["-e", "-c", step.run], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: root + ":" + process.env.PATH,
      GITHUB_WORKSPACE: root, RUNNER_TEMP: root, GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: "example/repo", GITHUB_SHA: "fixture-sha" } });
    if (!existsSync(join(root, "arguments"))) return assert.notEqual(result.status, 0);
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(join(root, "arguments"), "utf8").trim().split("\n");
    const value = name => args[args.indexOf(name) + 1];
    assert.ok(args.includes("--generate-notes"));
    return { notes: readFileSync(value("--notes-file"), "utf8").trim(), previous: value("--notes-start-tag") };
  };
  const notes = "# Release Notes\n\n## v1.2.10\n\n- Newest.\n\n## v1.2.1\n\n- **Middle.** With `code`.\n- Second.\n\n## v1.1.9\n\n- Oldest.\n";
  assert.deepEqual(publish("v1.2.10", notes), { notes: "- Newest.", previous: "v1.2.1" });
  assert.deepEqual(publish("v1.2.1", notes), { notes: "- **Middle.** With `code`.\n- Second.", previous: "v1.1.9" });
  assert.equal(publish("v1.3.0", notes), undefined, "a version without notes is not published");
  assert.equal(publish("v1.2.10", notes.replace("- Newest.", "")), undefined, "empty notes are not published");
  // The release pull request finds missing notes, before a tag exists.
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.ok(publish("v" + version, readFileSync("RELEASE_NOTES.md", "utf8")).notes, "RELEASE_NOTES.md describes v" + version);
});

test("the shards of each platform run every test file exactly once", () => {
  const all = readdirSync("tests").filter(name => /\.test\.(?:ts|mjs)$/.test(name)).sort();
  assert.ok(all.length > 300);
  assert.deepEqual(shardFiles(readdirSync("tests")), all);
  for (const name of ["test-linux", "test-macos", "test-windows"]) {
    const { shard } = jobs[name].strategy.matrix;
    assert.deepEqual(shard, shard.map((_, at) => at + 1));
    assert.deepEqual(Object.keys(jobs[name].strategy.matrix), ["shard"]);
    assert.equal(jobs[name].strategy["fail-fast"], false);
    const step = jobs[name].steps.find(item => item.run === "npm test");
    assert.equal(step.env.TEST_SHARD, "${{ matrix.shard }}/${{ strategy.job-total }}");
    assert.equal(step.if, undefined);
    // Only a pull request may run fewer tests, and never on macOS.
    if (name === "test-macos") assert.equal(step.env.TEST_ONLY, undefined);
    else for (const event_name of ["pull_request", "merge_group", "push", "workflow_dispatch"]) {
      const only = tests => evaluate(/^\$\{\{ (.*) \}\}$/.exec(step.env.TEST_ONLY)[1], { github: { event_name }, needs: { earlier: { outputs: { tests } } } });
      assert.equal(only("a.test.ts"), event_name === "pull_request" ? "a.test.ts" : "", event_name);
      assert.equal(only(undefined), "", event_name);
    }
    const dealt = shard.map(index => shardFiles(all, index + "/" + shard.length));
    assert.deepEqual(dealt.flat().sort(), all);
    // Steps that need to run only once must name a shard that exists.
    for (const { if: condition } of jobs[name].steps) {
      if (condition) assert.ok(shard.some(index => condition === "matrix.shard == " + index), condition);
    }
  }
  for (const invalid of ["", "0/3", "4/3", "1", "1/0", "a/b", "1/3 "]) assert.throws(() => shardFiles(all, invalid), /TEST_SHARD/, invalid);
});

test("a test file that never exits is stopped and named before its CI step runs out of time", t => {
  const steps = Object.values(jobs).flatMap(job => job.steps ?? []).filter(step => step.run === "npm test");
  assert.equal(steps.length, 3);
  for (const step of steps) assert.ok(step["timeout-minutes"] >= 20, step.name);

  const file = join(fixture(t), "stuck.test.mjs");
  writeFileSync(file, 'import { it } from "node:test"; it("passes", () => { setInterval(() => {}, 1000); });');
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = spawnSync(process.execPath, ["--import", "./tests/setup-env.mjs", "--test", "--test-reporter=tap", file],
    { encoding: "utf8", env: { ...env, TEST_FILE_MINUTES: "0.03" }, timeout: 30_000 });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /^ok 1 - passes$/m);
  assert.match(run.stdout, /stuck\.test\.mjs did not exit within 0\.03 minutes\. Still open: .*Timeout/);
});

test("test files keep the transform cache and the processes they start do not", () => {
  // tsx reads the setting once, when it loads. setup-env.mjs runs after that.
  assert.equal(process.env.TSX_DISABLE_CACHE, "1");
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(scripts.test, "node scripts/run-tests.mjs");
  assert.doesNotMatch(readFileSync("scripts/run-tests.mjs", "utf8"), /no-cache|TSX_DISABLE_CACHE/);
});

test("a PR cannot point the README at an unpublished release, and publication does not wait for that check", () => {
  const links = workflow("install-links");
  assert.deepEqual(links.permissions, { contents: "read" });
  // No path or branch filter: a required check that never reports would block unrelated PRs.
  assert.deepEqual(links.on, { pull_request: null, merge_group: null });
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

test("only a pull request, the merge queue or a push to main can skip the long policy checks, and only after the same inputs passed", () => {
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

  const looks = (event_name, ref, { release, key = "a" } = {}) => evaluate(step("earlier").if,
    { github: { event_name, ref }, inputs: { release }, steps: { inputs: { outputs: { key } } } });
  assert.equal(looks("pull_request", "refs/pull/1/merge"), true);
  assert.equal(looks("merge_group", "refs/heads/gh-readonly-queue/main/pr-1-abc"), true);
  assert.equal(looks("push", "refs/heads/main"), true);
  for (const release of [true, false]) assert.equal(looks("push", "refs/tags/v1.0.0", { release }), false);
  assert.equal(looks("push", "refs/heads/main", { release: true }), false);
  for (const event of ["schedule", "workflow_dispatch"]) assert.equal(looks(event, "refs/heads/main"), false, event);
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
  assert.equal(jobs.linux.name, "ubuntu-24.04");
  assert.deepEqual(jobs.linux.needs, ["earlier", "guest-linux", "test-linux", "browser-linux", "approval-regressions"]);
  assert.deepEqual(jobs.windows.needs, ["earlier", "guest-linux", "test-windows", "wsl", "wsl-arm"]);
  assert.deepEqual(jobs.macos.needs, ["earlier", ...MAC_JOBS]);
  assert.equal(jobs["test-windows"].needs, "earlier");
  assert.deepEqual(jobs["test-linux"].needs, ["earlier", "guest-linux"]);
  assert.equal(jobs.wsl.needs, "guest-linux");
  for (const name of ["test-macos", "package-macos"]) {
    assert.ok([jobs[name].needs].flat().includes("guest-macos"));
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
  assert.ok(commands("approval-regressions").includes("npm run check:authorization-mutations"));
  assert.ok(commands("package-macos").some(cmd => cmd.includes("codesign --verify")));
  assert.ok(jobs.wsl.steps.some(step => step.if === "inputs.release" && step.run?.endsWith("scripts/smoke-wsl-release.mjs")));
});

test("a test that can leave itself out is required in a job that has what it needs", () => {
  const files = readdirSync("tests").filter(name => /\.test\.(?:ts|mjs)$/.test(name)).map(name => "tests/" + name);
  const listed = job => REQUIRED_TESTS.filter(test => test.job === job).map(test => test.file).sort();
  // A test that asks for Chrome or the browser image skips without it. A new one must join the list.
  const asks = pattern => files.filter(file => file !== "tests/ci-workflows.test.mjs" && pattern.test(readFileSync(file, "utf8")));
  assert.deepEqual([...listed("browser-linux"), ...listed("wsl-arm")].sort(), asks(/\bgetBrowserImageStatus\(/));
  assert.deepEqual(listed("static-analysis"), asks(/process\.env\.UNSWITCH_TEST_CHROME\b/));
  assert.equal(new Set(REQUIRED_TESTS.map(test => test.name)).size, REQUIRED_TESTS.length);
  for (const { file, name } of REQUIRED_TESTS) assert.ok(readFileSync(file, "utf8").includes(JSON.stringify(name)), name);

  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(scripts["check:required"], "node --import tsx scripts/check-required-tests.ts");
  for (const [job, command] of [["browser-linux", "npm run check:required -- browser-linux"], ["static-analysis", "UNSWITCH_TEST_CHROME=1 npm run check:required -- static-analysis"]]) {
    const step = jobs[job].steps.find(item => item.run === command);
    assert.ok(step && !step.if && !step["continue-on-error"], job);
  }
  assert.deepEqual([...new Set(REQUIRED_TESTS.map(test => test.job))].sort(), ["browser-linux", "static-analysis", "wsl-arm"]);
});

test("the browser session job tests an image that its files build, and only main saves one, after it passed", { skip: process.platform === "win32" }, t => {
  const { steps } = jobs["browser-linux"];
  const at = find => steps.findIndex(find);
  const restore = steps[at(step => step.uses?.startsWith("actions/cache/restore@"))], save = steps.at(-1);
  const build = at(step => step.run?.includes("npm run build:browser-image")), run = at(step => step.run === "npm run check:required -- browser-linux");
  assert.ok(steps.indexOf(restore) < build && build < run && run < steps.length - 1);
  assert.match(steps.find(step => step.id === "key").run, /\$\(node scripts\/guest-cache-key\.mjs browser\)/);
  // The newest image under the same files. Each run that builds one saves it under a name of its own.
  assert.equal(restore.with["restore-keys"], "${{ steps.key.outputs.image }}");
  assert.equal(restore.with.key, restore.with["restore-keys"] + "${{ github.run_id }}");
  assert.match(save.uses, /^actions\/cache\/save@/);
  assert.deepEqual(save.with, { path: restore.with.path, key: restore.with.key });

  const happens = (step, event_name, ref, found = "") => evaluate(step.if.replaceAll("cache-matched-key", "found"),
    { github: { event_name, ref }, steps: { image: { outputs: { found } } } });
  const main = "refs/heads/main", queue = "refs/heads/gh-readonly-queue/main/pr-1-abc";
  // Alpine updates Chromium, so the scheduled run looks for no saved image and builds a new one.
  assert.equal(happens(restore, "schedule", main), false);
  for (const event of ["pull_request", "merge_group", "push", "workflow_dispatch"]) assert.equal(happens(restore, event, main), true, event);
  for (const [found, built] of [["", true], ["browser-image-v1-a-1", false]]) {
    assert.equal(happens(steps[build], "push", main, found), built);
    assert.equal(happens(save, "push", main, found), built);
    for (const [event, ref] of [["pull_request", "refs/pull/1/merge"], ["merge_group", queue], ["push", "refs/tags/v1.0.0"]]) assert.equal(happens(save, event, ref, found), false, ref);
  }

  // Three tries, because the packages come from the internet. The step fails when none works.
  const root = fixture(t);
  const tries = worksAt => {
    writeFileSync(join(root, "count"), "");
    const script = `npm() { printf x >> count; test "$(wc -c < count)" -ge ${worksAt}; }; sleep() { :; }\n${steps[build].run}`;
    const { status } = spawnSync("bash", ["-e", "-c", script], { cwd: root, encoding: "utf8" });
    return [status, readFileSync(join(root, "count"), "utf8").length];
  };
  assert.deepEqual(tries(1), [0, 1]);
  assert.deepEqual(tries(3), [0, 3]);
  assert.deepEqual(tries(4), [1, 3]);

  // The jobs that start guest VMs share one setup, and the scheduled run needs the guest from this artifact.
  const { runs } = parse(readFileSync(".github/actions/prepare-linux/action.yml", "utf8"));
  for (const job of ["test-linux", "browser-linux"]) assert.equal(jobs[job].steps[1].uses, "./.github/actions/prepare-linux", job);
  const artifact = runs.steps.find(step => step.uses?.startsWith("actions/download-artifact@")).with.name;
  assert.equal(artifact, "gondolin-Linux");
  const upload = parse(readFileSync(".github/actions/build-guest/action.yml", "utf8")).runs.steps.find(step => step.with?.name === "gondolin-${{ runner.os }}");
  assert.equal(upload.if, "inputs.upload == 'true'");
  for (const file of BROWSER_INPUTS) assert.ok(existsSync(file), file);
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
  // Only this job has both Windows and its WSL, so only here can a Windows folder really be shared.
  const folders = jobs.wsl.steps.find(item => item.run?.endsWith("scripts/smoke-wsl-folders.mjs"));
  assert.ok(folders && !folders.if && folders["timeout-minutes"] > 0);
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

test("one job starts the guest inside the Windows ARM64 image on an ARM machine, before anything merges or is released", () => {
  const job = jobs["wsl-arm"];
  assert.match(job["runs-on"], /-arm$/);
  const [build, download, boot] = ["Build or restore the image", "Download the image of this release",
    "Boot the packaged guest inside the image and use the policy channel"].map(name => job.steps.find(step => step.name === name));
  // A release tests the file it publishes, and any other run the image that its own commit builds.
  assert.equal(build.if, "${{ !inputs.release }}");
  assert.equal(download.if, "inputs.release");
  assert.equal(download.with.name, "release-linux-arm64");
  const published = workflow("release").jobs["build-platform"].steps.at(-1);
  assert.equal(published.with.name, "release-${{ matrix.plat }}-${{ matrix.arch }}");
  assert.equal(boot.run, "node scripts/smoke-wsl-image.mjs " + download.with.path);
  assert.ok(!boot.if && !boot["continue-on-error"]);
  // Then the browser, on the emulated processor that those PCs get too. A release publishes what main has tested.
  const browser = job.steps.at(-1);
  assert.equal(browser.run, "npm run check:required -- wsl-arm");
  assert.equal(browser.if, "${{ !inputs.release }}");
  assert.ok(!browser["continue-on-error"] && job.steps.indexOf(boot) < job.steps.indexOf(browser));

  // Artifact names say nothing about the architecture, so a second Linux build in the same run must keep its own.
  assert.equal(build.with.upload, false);
  const { inputs, runs } = parse(readFileSync(".github/actions/build-guest/action.yml", "utf8"));
  assert.equal(inputs.upload.default, "true");
  const uploads = runs.steps.filter(step => step.uses?.startsWith("actions/upload-artifact@"));
  assert.ok(uploads.length > 0);
  for (const { name, if: condition } of uploads) {
    const runsWith = upload => ["Linux", "macOS"].some(os => evaluate(condition, { inputs: { upload }, runner: { os }, github: { event_name: "push" } }));
    assert.deepEqual([runsWith("true"), runsWith("false")], [true, false], name);
  }
});

test("the Windows image runs in a container with every launcher check except the one for a WSL kernel", async t => {
  const source = readFileSync("packaging/windows/wsl-controller", "utf8");
  const lines = text => text.split("\n");
  const launcher = launcherForContainer(source);
  const removed = lines(source).filter(line => !lines(launcher).includes(line));
  assert.equal(removed.length, 1);
  assert.match(removed[0], /osrelease.*fail 1 "unexpected kernel/);
  assert.equal(lines(launcher).length, lines(source).length - 1);
  assert.throws(() => launcherForContainer(launcher), /exactly one kernel check/);

  const root = fixture(t);
  const archive = join(root, "unswitch-wsl-arm64.tar.gz");
  writeFileSync(archive, "fixture");
  writeFileSync(archive + ".sha256", "a".repeat(64));
  await assert.rejects(importImage(root, root, () => assert.fail("unverified import")), /digest mismatch/);
  writeFileSync(archive + ".sha256", createHash("sha256").update("fixture").digest("hex") + "  archive");
  const calls = [];
  const launch = await importImage(root, root, async args => {
    calls.push(args);
    return args[0] === "import" ? "sha256:fixture\n" : source;
  });
  assert.deepEqual(calls[0], ["import", archive]);
  assert.deepEqual(calls[1].slice(-3), ["sha256:fixture", "/usr/bin/cat", "/usr/local/libexec/unswitch-gondolin"]);
  const args = launch("--run");
  assert.deepEqual(args.slice(-3), ["sha256:fixture", "/usr/local/libexec/unswitch-gondolin", "--run"]);
  assert.equal(args[args.indexOf("--user") + 1], "unswitch");
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.ok(!args.includes("--privileged"));
  const mounted = args[args.indexOf("--volume") + 1].slice(0, -":/usr/local/libexec/unswitch-gondolin:ro".length);
  assert.equal(readFileSync(mounted, "utf8"), launcher);
  if (process.platform !== "win32") assert.equal(spawnSync("sh", ["-n", mounted]).status, 0);
});

test("the guest check follows a guest started by another command, and fails if it stops early or answers wrongly", t => {
  // Speaks the guest's side of the protocol, up to the given step.
  const guest = join(fixture(t), "guest.mjs");
  writeFileSync(guest, `
    import { createInterface } from "node:readline";
    const [stdout, last] = process.argv.slice(2);
    const send = frame => console.log("C" + JSON.stringify(frame));
    console.log("UNSWITCH-GUEST/1");
    for await (const line of createInterface({ input: process.stdin })) {
      if (line === "C+") send({ op: "ready" });
      else if (JSON.parse(line.slice(1)).op === "exec") {
        if (last === "exec") process.exit(0);
        send({ op: "effect", id: 1, effect: "http", payload: { url: "https://example.test/smoke", method: "GET" } });
      } else send({ op: "exit", code: 0, stdout });
    }
  `);
  const smoke = (...args) => spawnSync(process.execPath, ["scripts/smoke-guest.mjs", process.execPath, guest, ...args], { encoding: "utf8", timeout: 60_000 });
  const passed = smoke("42\nreviewed");
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /Packaged guest executed Python/);
  assert.notEqual(smoke("41\nreviewed").status, 0);
  assert.notEqual(smoke("42\nreviewed", "exec").status, 0);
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
