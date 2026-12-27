// Tells CI in the merge queue and on main which tests already passed on exactly these files.
// Each platform's required check in ci.yml leaves an artifact named after the Git tree it tested, before it reports.
// So one system can be skipped when another failed or, as most pull requests do with macOS, was left to the queue.
// A cache could not carry this, because neither the queue nor main can read the caches of a pull request.
// When it cannot be sure it fails or reports no pass, and CI then runs every test.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Reads a path below this repository from the GitHub API. */
export function githubApi({ GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env) {
  return async path => {
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
      headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}.`);
    return response.json();
  };
}

/** The run that left this artifact, or undefined. */
export async function passingRun({ artifact, repositoryId, api }) {
  const { artifacts } = await api(`actions/artifacts?per_page=100&name=${artifact}`);
  for (const { expired, workflow_run: source } of artifacts) {
    // A fork could edit the workflow and leave this artifact without testing anything.
    if (expired || source?.head_repository_id !== repositoryId) continue;
    const run = await api(`actions/runs/${source.id}`);
    if (run.path === ".github/workflows/ci.yml" && ["pull_request", "merge_group"].includes(run.event)) return run;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { BEFORE, TREE, GITHUB_EVENT_NAME, GITHUB_REPOSITORY_ID, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const report = message => {
    console.log(message);
    appendFileSync(GITHUB_STEP_SUMMARY, message + "\n\n");
  };
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  let lockfileChanged = false;
  if (GITHUB_EVENT_NAME === "push") {
    git("fetch", "--quiet", "--depth=1", "origin", BEFORE);
    lockfileChanged = git("diff", "--name-only", BEFORE, "HEAD", "--", "package-lock.json") !== "";
  }
  if (lockfileChanged) {
    report("Running every test: package-lock.json changed, and these jobs save the npm caches that pull requests start from.");
  } else {
    for (const [system, name] of [["linux", "Linux"], ["windows", "Windows"], ["macos", "macOS"]]) {
      const run = await passingRun({ artifact: `ci-passed-${system}-${TREE}`, repositoryId: Number(GITHUB_REPOSITORY_ID), api: githubApi() });
      if (run) appendFileSync(GITHUB_OUTPUT, system + "_passed=true\n");
      report(run ? `Skipping the ${name} tests: they passed on the same files in ${run.html_url}.` : `Running the ${name} tests.`);
    }
  }
}
