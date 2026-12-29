// Fail closed if a registry entry loses its checker, a file stops loading, or
// a required check is skipped. Consume runner events, not formatted test output.
import assert from "node:assert/strict";
import { run } from "node:test";
import { spec } from "node:test/reporters";

export async function runRequiredChecks(files: string[], required: string[], { testNamePatterns, concurrency = 3 }: { testNamePatterns?: RegExp; concurrency?: number } = {}) {
  assert.equal(new Set(required).size, required.length, "Duplicate required check name");
  const outcomes = new Map<string, string[]>(required.map(name => [name, []]));
  const stream = run({
    files, concurrency, testNamePatterns,
    execArgv: ["--import", "tsx", "--import", "./tests/setup-env.mjs"],
  });
  stream.on("test:fail", event => {
    process.exitCode = 1;
    outcomes.get(event.name)?.push("failed");
  });
  stream.on("test:pass", event => {
    // A skip without a reason has an empty one, so compare with undefined.
    const outcome = event.skip !== undefined ? `skipped${typeof event.skip === "string" && event.skip ? ` (${event.skip})` : ""}` : event.todo !== undefined ? "unfinished" : "passed";
    outcomes.get(event.name)?.push(outcome);
  });
  for await (const chunk of stream.compose(spec)) process.stdout.write(chunk);
  const problems = [...outcomes].filter(([, found]) => found.length !== 1 || found[0] !== "passed");
  assert.equal(problems.length, 0, "Each required check must run once and pass.\n" +
    problems.map(([name, found]) => `${name}: ${found.join(", ") || "never started"}`).join("\n"));
}
