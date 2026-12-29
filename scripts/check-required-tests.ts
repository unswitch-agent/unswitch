// Runs the tests that one CI job must not leave out: node --import tsx scripts/check-required-tests.ts browser-linux
import assert from "node:assert/strict";
import { REQUIRED_TESTS } from "./required-tests.mjs";
import { runRequiredChecks } from "./run-required-checks.ts";

const job = process.argv[2];
const tests = REQUIRED_TESTS.filter(test => test.job === job);
assert.ok(tests.length, `No required tests are listed for the job ${JSON.stringify(job)}.`);
// One file at a time: each VM or Chrome gets the whole computer, and the tests have deadlines.
await runRequiredChecks([...new Set(tests.map(test => test.file))], tests.map(test => test.name), { concurrency: 1 });
console.log(`All ${tests.length} required tests of ${job} ran and passed.`);
