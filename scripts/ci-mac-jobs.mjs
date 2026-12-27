// Decides whether a pull request can leave the Mac jobs to the merge queue.
// Few macOS runners are available at once, and they rarely find what Linux and Windows do not. So a pull
// request runs them only when it changes something made for macOS or for the policy kernel. The queue always
// runs them before anything reaches main. On a branch without a merge queue every pull request runs them.
// An error here leaves the answer unset, and the Mac jobs then run.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { githubApi } from "./ci-tested-tree.mjs";
import { POLICY_PROOF_INPUTS } from "./policy-proof-key.mjs";

/**
 * Files and folders that only the Mac jobs build or verify. Rules generated for the policy kernel are not listed
 * by source: a change to them also changes rust/, and `npm run check` refuses one without the other.
 */
export const MAC_INPUTS = [
  ...POLICY_PROOF_INPUTS, // Includes ci.yml, which defines these jobs.
  ".github/actions",
  "formal/quint",
  "packaging/guest",
  "packaging/mac",
  "packaging/qemu",
  "packaging/toolchain-pins.json",
  "plugins/fastforward/native",
  "scripts/build-policy-kernel.mjs",
  "scripts/check-decision-tables.mjs",
  "scripts/check-formal.mjs",
  "scripts/ci-mac-jobs.mjs",
  "server/files/sandbox",
  "server/security/policy-kernel.sha256",
  "server/security/policy-kernel.wasm",
  "server/security/process-sandbox.ts",
  "server/store/keyring",
];
const NATIVE_SOURCE = /\.(?:swift|entitlements|plist|c|cc|cpp|h|hpp|m|mm)$|(?:^|\/)CMakeLists\.txt$/;

// These name macOS, but the queue covers a new package version and no Mac job here reads the others.
const IGNORED = /\.md$|^package-lock\.json$|^\.github\/workflows\/release\.yml$/;

/** The files changed between two commits that need a Mac. */
export function macFiles(before, after, cwd = process.cwd()) {
  const diff = (...args) => execFileSync("git", ["diff", "--no-renames", "--no-ext-diff", "--no-color", ...args, before, after, "--"],
    { cwd, encoding: "utf8", maxBuffer: 1 << 29 });
  const files = diff("--name-only", "-z").split("\0").filter(Boolean);
  // One section for each file, in the same order, with the whole function around every change.
  const changes = diff("--function-context").split(/^diff --git /m).slice(1);
  if (changes.length !== files.length) throw new Error(`Expected ${files.length} changed files in the diff, not ${changes.length}.`);
  return files.filter((file, at) => !IGNORED.test(file) && (NATIVE_SOURCE.test(file) || /darwin/i.test(changes[at]) ||
    MAC_INPUTS.some(input => file === input || file.startsWith(input + "/"))));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { GITHUB_BASE_REF, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const rules = await githubApi()(`rules/branches/${encodeURIComponent(GITHUB_BASE_REF)}`);
  let message;
  if (!rules.some(rule => rule.type === "merge_queue")) {
    message = `Running the Mac jobs: no ruleset requires a merge queue for ${GITHUB_BASE_REF}.`;
  } else {
    // GitHub tests a merge of the pull request into its base, so the first parent is that base.
    execFileSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^2"]);
    const found = macFiles("HEAD^1", "HEAD");
    message = found.length
      ? `Running the Mac jobs for ${found.slice(0, 5).join(", ")}${found.length > 5 ? ` and ${found.length - 5} more` : ""}.`
      : "Leaving the Mac jobs to the merge queue: nothing here is made for macOS or the policy kernel.";
    if (!found.length) appendFileSync(GITHUB_OUTPUT, "defer_mac=true\n");
  }
  console.log(message);
  appendFileSync(GITHUB_STEP_SUMMARY, message + "\n");
}
