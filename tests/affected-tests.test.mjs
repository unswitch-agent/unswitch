import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { affectedTests, fileGraph, isTest, reach } from "../scripts/affected-tests.mjs";
import { chosenFiles, shardFiles } from "../scripts/run-tests.mjs";

/** The graph of a repository that holds these files. */
function graphOf(t, files) {
  const root = mkdtempSync(join(tmpdir(), "affected-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  for (const args of [["init", "-q"], ["add", "-A"]]) assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
  return fileGraph(root);
}

test("a change runs the tests that import it, directly or through other files, and no others", t => {
  const graph = graphOf(t, {
    "shared/names.ts": "export const name = 1;\n",
    "shared/shapes.ts": "export type Shape = string;\n",
    "server/list.ts": 'import { name } from "../shared/names.ts";\nimport type { Shape } from "../shared/shapes.ts";\nexport type { Shape } from "../shared/shapes.ts";\n',
    "server/lazy.ts": 'export const load = () => import("./list.ts");\nconst worker = new URL("./worker.mjs", import.meta.url);\n',
    "server/worker.mjs": "",
    "server/registry.ts": '// See ./worker.mjs and server/list.ts.\nexport const owners = ["server/list.ts"];\n',
    "src/page.tsx": 'import "@/page.css";\nimport { name } from "@shared/names";\nimport view from "./view";\n',
    "src/page.css": "", "src/view/index.tsx": "",
    "tests/helpers/app.ts": 'import "../../server/lazy.ts";\n',
    "tests/lazy.test.ts": 'import "./helpers/app.ts";\n',
    "tests/list.test.ts": 'import "../server/list.ts";\n',
    "tests/page.test.mjs": 'await import("../src/page.tsx");\n',
    "tests/registry.test.ts": 'import "../server/registry.ts";\n',
  });
  const runs = (...changed) => affectedTests(changed, graph).tests?.map(file => file.slice("tests/".length, file.indexOf(".test")));
  assert.deepEqual(runs("shared/names.ts"), ["lazy", "list", "page"]);
  assert.deepEqual(runs("server/list.ts"), ["lazy", "list"]);
  assert.deepEqual(runs("server/worker.mjs"), ["lazy"]);
  assert.deepEqual(runs("tests/helpers/app.ts"), ["lazy"]);
  assert.deepEqual(runs("tests/list.test.ts"), ["list"]);
  for (const file of ["src/page.css", "src/view/index.tsx"]) assert.deepEqual(runs(file), ["page"], file);
  assert.deepEqual(runs("server/registry.ts", "src/page.tsx"), ["page", "registry"]);
  // A deleted module: whatever imported it had to change too. A deleted test has nothing left to run.
  assert.deepEqual(runs("server/gone.ts", "server/registry.ts", "tests/gone.test.ts"), ["registry"]);
  // Only a type depends on this file, and types are gone when the tests run. No test covers it, so nothing is left out.
  assert.equal(runs("shared/shapes.ts"), undefined);
});

test("a change runs the tests that open, list or start it by name", t => {
  const graph = graphOf(t, {
    "install.sh": "node scripts/setup.mjs\n", "scripts/setup.mjs": "", "scripts/lint.mjs": "",
    "packaging/mac/build.sh": "", "packaging/mac/icon.txt": "", "packaging/pins.json": "{}", ".github/workflows/other.yml": "",
    "server/core/skills.ts": "", "server/app.ts": 'import "./core/skills.ts";\n', "skills/notes/SKILL.md": "", "plugins/music/locales/pt-BR.json": "{}",
    "tests/install.test.mjs": 'spawnSync("sh", [join(ROOT, "install.sh")]);\n',
    "tests/mac.test.mjs": 'readdirSync(path.join(ROOT, "packaging/mac"));\n',
    "tests/pins.test.mjs": 'readFileSync(new URL("../packaging/pins.json", import.meta.url));\n',
    "tests/tree.test.mjs": 'execFileSync("git", ["ls-files", "server", "plugins"]);\n',
    "tests/flows.test.mjs": 'const flow = name => readFileSync(".github/workflows/" + name + ".yml");\n',
    "tests/skills.test.ts": 'import "../server/core/skills.ts";\n',
    "tests/app.test.ts": 'import "../server/app.ts";\n',
  });
  const runs = file => affectedTests([file], graph).tests?.map(name => name.slice("tests/".length, name.indexOf(".test")));
  for (const file of ["install.sh", "scripts/setup.mjs"]) assert.deepEqual(runs(file), ["install"], file);
  for (const file of ["packaging/mac/build.sh", "packaging/mac/icon.txt"]) assert.deepEqual(runs(file), ["mac"], file);
  assert.deepEqual(runs("packaging/pins.json"), ["pins"]);
  assert.deepEqual(runs(".github/workflows/other.yml"), ["flows"]);
  assert.deepEqual(runs("server/app.ts"), ["app", "tree"]);
  assert.deepEqual(runs("plugins/music/locales/pt-BR.json"), ["tree"]);
  // Every server test loads the skills when it starts, as app.test.ts does here. Only those that use the reader themselves count.
  assert.deepEqual(runs("skills/notes/SKILL.md"), ["skills", "tree"]);
});

test("a change that cannot be placed, or that every test shares, runs every test", t => {
  const graph = graphOf(t, { "server/alone.ts": "", "server/data.bin": "", "tests/one.test.ts": "", "docs/guide.md": "", "README.md": "" });
  for (const file of ["server/alone.ts", "server/data.bin", "server/new-kind.xyz"]) {
    assert.deepEqual(affectedTests([file, "tests/one.test.ts"], graph), { reason: `no test is known to use ${file}` });
  }
  for (const file of ["package.json", "package-lock.json", "tsconfig.server.json", ".github/workflows/ci.yml", ".github/actions/build-guest/action.yml",
    "tests/setup-env.mjs", "scripts/run-tests.mjs", "scripts/affected-tests.mjs"]) {
    assert.deepEqual(affectedTests(["docs/guide.md", file], graph), { reason: `${file} can affect every test` });
  }
  // Text for people affects no test by itself, and an empty choice runs every test.
  assert.deepEqual(affectedTests(["docs/guide.md", "tests/one.test.ts"], graph), { tests: ["tests/one.test.ts"] });
  assert.deepEqual(affectedTests(["docs/guide.md", "README.md", "docs/new.md"], graph), { reason: "no test is known to use these files" });
});

test("the selection knows this repository", () => {
  const graph = fileGraph();
  const tests = [...graph.keys()].filter(isTest);
  assert.deepEqual(tests.map(file => file.slice("tests/".length)).sort(), shardFiles(readdirSync("tests")).filter(name => graph.has("tests/" + name)));
  const runs = file => {
    assert.ok(graph.has(file), file);
    return affectedTests([file], graph).tests;
  };
  // One example of each way a test reaches a file: a page, a worker, a script, a folder of data and an installer.
  for (const [file, name] of [["src/features/start/StartPage.tsx", "start-ui.test.mjs"], ["server/files/worker.mjs", "files-paths.test.ts"],
    ["scripts/ci-wsl.mjs", "ci-workflows.test.mjs"], ["packaging/guest/worker.py", "native-code.test.ts"], ["tests/account-authorization.test.ts", "policy-contract.test.mjs"], ["skills/unswitch-guide/SKILL.md", "skills-plugins.test.ts"], ["install.sh", "install-and-launcher.test.mjs"]]) {
    assert.ok(runs(file).includes("tests/" + name), file + " must run " + name);
  }
  // This one reads every file, so it always runs.
  assert.ok(runs("README.md").includes("tests/static-invariants.test.ts"));
  assert.deepEqual(affectedTests(["docs/new.md"], graph).tests, ["tests/static-invariants.test.ts"]);
  // Most server tests open the store, and few open a page. A graph that stops telling them apart is of no use.
  assert.ok(runs("server/store/db.ts").length > tests.length / 2);
  assert.ok(runs("src/features/start/StartPage.tsx").length < tests.length / 4);
  // App code lists paths as data in the consent registry. Following those would tie almost every test together.
  assert.ok(!reach(graph, "shared/consent-registry.ts").has("server/voice/index.ts"));
});

test("npm test runs only the named files, and refuses a name it does not know", () => {
  const names = ["a.test.ts", "b.test.mjs", "c.test.ts", "helpers"];
  for (const unset of [undefined, ""]) assert.deepEqual(chosenFiles(names, unset), names);
  assert.deepEqual(chosenFiles(names, "a.test.ts c.test.ts"), ["a.test.ts", "c.test.ts"]);
  for (const only of ["d.test.ts", "a.test.ts d.test.ts", "a.test.ts,c.test.ts", "tests/a.test.ts"]) assert.throws(() => chosenFiles(names, only), /TEST_ONLY names/, only);
  const run = env => spawnSync(process.execPath, ["scripts/run-tests.mjs"], { encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: "", ...env } });
  // A shard with nothing to do passes, so the other shards decide.
  const { status, stdout } = run({ TEST_ONLY: "typography-ui.test.mjs", TEST_SHARD: "2/3" });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /: 0 files that this change can affect/);
  assert.notEqual(run({ TEST_ONLY: "missing.test.ts" }).status, 0);
});
