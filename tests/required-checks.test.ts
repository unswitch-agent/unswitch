import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("a required test must run once, finish and pass", { timeout: 60_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-required-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runner = pathToFileURL(path.resolve("scripts/run-required-checks.ts")).href;
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const check = (name: string, body: string) => {
    const file = path.join(dir, name.replace(/\W+/g, "-"));
    fs.writeFileSync(file + ".test.mjs", `import { describe, it, test } from "node:test";\n${body}\n`);
    // A script given with -e would run again in place of every test file.
    fs.writeFileSync(file + ".mjs", `import { runRequiredChecks } from ${JSON.stringify(runner)};
      await runRequiredChecks([${JSON.stringify(file + ".test.mjs")}], ["required case"]);`);
    return new Promise<{ name: string; passed: boolean; output: string }>(resolve =>
      execFile(process.execPath, ["--import", "tsx", file + ".mjs"], { env }, (error, stdout, stderr) => resolve({ name, passed: !error, output: stdout + stderr })));
  };
  const cases: [name: string, body: string, reason?: RegExp][] = [
    ["runs", 'test("other", () => {}); test("required case", () => {});'],
    ["runs in a group", 'describe("group", () => { it("required case", () => {}); });'],
    ["skipped", 'test("required case", t => t.skip("No image"));', /required case: skipped \(No image\)/],
    ["skipped without a reason", 'test("required case", t => t.skip(""));', /required case: skipped/],
    ["skipped by an option", 'test("required case", { skip: true }, () => {});', /required case: skipped/],
    ["unfinished", 'test("required case", { todo: true }, () => {});', /required case: unfinished/],
    ["renamed", 'test("required case 2", () => {});', /required case: never started/],
    ["never registered", 'if (process.env.NO_SUCH_VARIABLE) test("required case", () => {});', /required case: never started/],
    ["failed", 'test("required case", () => { throw new Error("no"); });', /required case: failed/],
    ["twice", 'test("required case", () => {}); test("required case", () => {});', /required case: passed, passed/],
    ["twice, once skipped", 'test("required case", () => {}); test("required case", t => t.skip("No image"));', /required case: passed, skipped/],
    ["stopped early", 'test("required case", async () => { process.exit(0); });', /required case: (?:never started|failed)/],
    ["another one failed", 'test("required case", () => {}); test("other", () => { throw new Error("no"); });', /✖ other/],
  ];
  const results = await Promise.all(cases.map(([name, body]) => check(name, body)));
  assert.deepEqual(results.filter(item => item.passed).map(item => item.name), ["runs", "runs in a group"]);
  for (const [at, [name, , reason]] of cases.entries()) if (reason) assert.match(results[at]!.output, reason, name);
});
