// Runs every test file (`npm test`), or the share named by TEST_SHARD, such as 2/3.
// TEST_ONLY limits that to the named files. CI sets it on pull requests: scripts/affected-tests.mjs explains.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Deals the sorted files out in turn, so each one runs in exactly one shard on every OS. */
export function shardFiles(names, shard = "1/1") {
  const [, index, total] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(shard) ?? []).map(Number);
  if (!(index <= total)) throw new Error(`TEST_SHARD must look like 2/3, not ${JSON.stringify(shard)}.`);
  return names.filter(name => /\.test\.(?:ts|mjs)$/.test(name)).sort().filter((_, at) => at % total === index - 1);
}

/** The files that TEST_ONLY names, separated by spaces, or every file when it is not set. */
export function chosenFiles(names, only) {
  if (!only) return names;
  const chosen = only.split(" ");
  const unknown = chosen.find(name => !names.includes(name));
  if (unknown !== undefined) throw new Error(`TEST_ONLY names ${JSON.stringify(unknown)}, which is not in tests/.`);
  return chosen;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { TEST_SHARD, TEST_ONLY, ...env } = process.env;
  const files = shardFiles(chosenFiles(readdirSync("tests"), TEST_ONLY), TEST_SHARD);
  if (TEST_SHARD || TEST_ONLY) console.log(`Test shard ${TEST_SHARD ?? "1/1"}: ${files.length} files${TEST_ONLY ? " that this change can affect" : ""}`);
  if (!files.length) {
    if (!TEST_ONLY) throw new Error("No test files to run.");
    process.exit();
  }
  const { status, error } = spawnSync(process.execPath,
    ["--import", "tsx", "--import", "./tests/setup-env.mjs", "--test", "--test-concurrency=3", ...files.map(name => "tests/" + name)],
    { env, stdio: "inherit" });
  if (error) throw error;
  process.exitCode = status ?? 1;
}
