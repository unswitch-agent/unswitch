// Decides what a pull request can leave to the merge queue, which runs everything before it reaches main.
// - The Mac jobs. Few macOS runners are available at once, and they rarely find what Linux and Windows do not. So a
//   pull request runs them only when it changes something made for macOS or for the policy kernel.
// - The approval regression check. It plants faults in approval code, so its result can only change with that code.
// - The Hosted Browser session, when the change cannot affect one of its tests.
// - Linux and Windows tests that the change cannot affect. scripts/affected-tests.mjs finds the others.
// On a branch without a merge queue nothing is left out. An error here leaves the answers unset, and everything runs.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { affectedTests, fileGraph, isTest } from "./affected-tests.mjs";
import { APPROVAL_INPUTS } from "./check-authorization-mutations.mjs";
import { githubApi } from "./ci-tested-tree.mjs";
import { POLICY_PROOF_INPUTS } from "./policy-proof-key.mjs";
import { REQUIRED_TESTS } from "./required-tests.mjs";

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
  "scripts/ci-pull-request.mjs",
  "server/files/sandbox",
  "server/security/policy-kernel.sha256",
  "server/security/policy-kernel.wasm",
  "server/security/process-sandbox.ts",
  "server/store/keyring",
];
/** What the Hosted Browser session job runs besides its tests. */
export const BROWSER_INPUTS = ["scripts/check-required-tests.ts", "scripts/guest-cache-key.mjs", "scripts/install-browser-image.ts",
  "scripts/required-tests.mjs", "scripts/run-required-checks.ts"];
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

function changedFiles(before, after, cwd = process.cwd()) {
  return execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", before, after, "--"], { cwd, encoding: "utf8" }).split("\0").filter(Boolean);
}

/** The files changed between two commits that the approval regression check depends on. */
export const approvalFiles = (before, after, cwd) => changedFiles(before, after, cwd).filter(file => APPROVAL_INPUTS.includes(file));

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { GITHUB_BASE_REF, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const report = message => {
    console.log(message);
    appendFileSync(GITHUB_STEP_SUMMARY, message + "\n\n");
  };
  const rules = await githubApi()(`rules/branches/${encodeURIComponent(GITHUB_BASE_REF)}`);
  if (!rules.some(rule => rule.type === "merge_queue")) {
    report(`Running every job: no ruleset requires a merge queue for ${GITHUB_BASE_REF}.`);
  } else {
    // GitHub tests a merge of the pull request into its base, so the first parent is that base.
    execFileSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^2"]);
    for (const [output, name, find] of [["defer_mac", "Mac jobs", macFiles], ["defer_approval_check", "approval regression check", approvalFiles]]) {
      const found = find("HEAD^1", "HEAD");
      if (!found.length) appendFileSync(GITHUB_OUTPUT, output + "=true\n");
      report(found.length
        ? `Running the ${name} for ${found.slice(0, 5).join(", ")}${found.length > 5 ? ` and ${found.length - 5} more` : ""}.`
        : `Leaving the ${name} to the merge queue: nothing here can change the result.`);
    }
    const graph = fileGraph();
    const changed = changedFiles("HEAD^1", "HEAD");
    const { tests, reason } = affectedTests(changed, graph);
    if (tests) appendFileSync(GITHUB_OUTPUT, `tests=${tests.map(test => basename(test)).join(" ")}\n`);
    report(tests
      ? `Running ${tests.length} of ${[...graph.keys()].filter(isTest).length} test files on Linux and Windows. This change cannot affect the others, and the merge queue runs them all.`
      : `Running every test: ${reason}.`);
    const browserTests = REQUIRED_TESTS.filter(test => test.job === "browser-linux").map(test => test.file);
    if (tests && !browserTests.some(file => tests.includes(file)) && !BROWSER_INPUTS.some(file => changed.includes(file))) {
      appendFileSync(GITHUB_OUTPUT, "defer_browser=true\n");
      report("Leaving the Hosted Browser session to the merge queue: nothing here can change the result.");
    }
  }
}
