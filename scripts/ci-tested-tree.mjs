// Tells CI on main whether a pull request already passed every check on exactly these files.
// A passing pull request run leaves an artifact named after the Git tree it tested (`verdict` in ci.yml).
// A cache could not carry this, because main cannot read the caches of a pull request.
// When it cannot be sure it fails or reports no pass, and CI then runs every test.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The run that passed on this tree, or undefined. `api` reads a path below the repository. */
export async function passingRun({ tree, repositoryId, api }) {
  const { artifacts } = await api(`actions/artifacts?per_page=100&name=ci-passed-tree-${tree}`);
  for (const { expired, workflow_run: source } of artifacts) {
    // A fork could edit the workflow and leave this artifact without testing anything.
    if (expired || source?.head_repository_id !== repositoryId) continue;
    const run = await api(`actions/runs/${source.id}`);
    if (run.path === ".github/workflows/ci.yml" && run.event === "pull_request" && run.conclusion === "success") return run;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { BEFORE, TREE, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, GITHUB_TOKEN, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  git("fetch", "--quiet", "--depth=1", "origin", BEFORE);
  const run = git("diff", "--name-only", BEFORE, "HEAD", "--", "package-lock.json")
    // The test jobs on main also save the npm caches that pull requests start from.
    ? undefined
    : await passingRun({
      tree: TREE,
      repositoryId: Number(GITHUB_REPOSITORY_ID),
      api: async path => {
        const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
          headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}.`);
        return response.json();
      },
    });
  if (run) appendFileSync(GITHUB_OUTPUT, "passed=true\n");
  const message = run ? `Skipping the test suites: ${run.html_url} passed on the same files.` : "Running the test suites.";
  console.log(message);
  appendFileSync(GITHUB_STEP_SUMMARY, message + "\n");
}
