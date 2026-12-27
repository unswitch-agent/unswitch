// Runs every test file (`npm test`), or the share named by TEST_SHARD, such as 2/3.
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { TEST_SHARD, ...env } = process.env;
  const files = shardFiles(readdirSync("tests"), TEST_SHARD);
  if (!files.length) throw new Error("No test files to run.");
  if (TEST_SHARD) console.log(`Test shard ${TEST_SHARD}: ${files.length} files`);
  const { status, error } = spawnSync(process.execPath,
    ["--import", "tsx", "--import", "./tests/setup-env.mjs", "--test", "--test-concurrency=3", ...files.map(name => "tests/" + name)],
    { env, stdio: "inherit" });
  if (error) throw error;
  process.exitCode = status ?? 1;
}
