// Fail closed if a registry entry loses its checker, a file stops loading, or
// a required check is skipped. Consume runner events, not formatted test output.
import assert from "node:assert/strict";
import { run } from "node:test";
import { spec } from "node:test/reporters";

export async function runRequiredChecks(files: string[], required: string[], testNamePatterns?: RegExp) {
  assert.equal(new Set(required).size, required.length, "Duplicate required check name");
  const pending = new Set(required);
  const stream = run({
    files, concurrency: 3, testNamePatterns,
    execArgv: ["--import", "tsx", "--import", "./tests/setup-env.mjs"],
  });
  stream.on("test:fail", () => { process.exitCode = 1; });
  stream.on("test:pass", event => {
    if (event.skip || event.todo || !required.includes(event.name)) return;
    assert.ok(pending.delete(event.name), "Duplicate check " + event.name);
  });
  for await (const chunk of stream.compose(spec)) process.stdout.write(chunk);
  assert.equal(pending.size, 0, "Missing or skipped checks " + [...pending].join(", "));
}
