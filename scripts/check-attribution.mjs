#!/usr/bin/env node
// Keeps Claude's attribution out of commits and pull request descriptions, hidden lines included.
//
//   node scripts/check-attribution.mjs --commits <revisions for git log>
//     Fails if one of these commits is signed by Claude or carries a co-author line, a session link or a footer.
//   node scripts/check-attribution.mjs --pull-request
//     Removes the same lines from the description of the pull request that started this GitHub workflow.
//
// unswitch, unswitch-web and unswitch-cards each have a copy of this file. Keep them the same. Its tests are in unswitch.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Claude Projects hides this comment at the top of a description. It can share its line with other text. */
const HIDDEN_COMMENT = /<!--\s*claude-projects-attribution\b[\s\S]*?-->/gi;

/** Each pattern describes a whole line, so a sentence that only mentions one of these stays. */
const ATTRIBUTION_LINES = [
  /^[\s_*🤖]*Generated (?:with|by) \[?Claude(?: Code)?\]?(?:\([^)]*\))?[\s_*.]*$/iu,
  /^[\s_*]*Requested by .*\]\(https:\/\/claude\.ai\/[^)]*\)[\s_*.]*$/i,
  /^\s*<?https:\/\/claude\.ai\/(?:code|project|chat)\/\S*\s*$/i,
  /^\s*Claude-Session:/i,
];

/** A person can be called Claude, so the name alone counts only without an address. */
function isClaude(name, email) {
  return /^noreply@anthropic\.com$/i.test(email)
    || /^(?:\d+\+)?claude(?:\[bot\])?@users\.noreply\.github\.com$/i.test(email)
    || /^claude (?:code|opus|sonnet|haiku|fable)\b/i.test(name)
    || (/^claude$/i.test(name) && !email);
}

function isAttribution(line) {
  const coAuthor = /^\s*Co-authored-by:\s*([^<]*?)\s*(?:<([^>]*)>)?\s*$/i.exec(line);
  if (coAuthor) return isClaude(coAuthor[1], coAuthor[2] ?? "");
  return ATTRIBUTION_LINES.some(pattern => pattern.test(line));
}

/** The description without attribution. Text that has none comes back exactly as it was. */
export function cleanDescription(text) {
  const visible = text.replace(HIDDEN_COMMENT, "");
  const lines = visible.split(/\r?\n/);
  const kept = lines.filter(line => !isAttribution(line));
  if (visible === text && kept.length === lines.length) return text;
  while (kept.length && !kept[0].trim()) kept.shift();
  // A footer often follows a rule, which has nothing left to separate.
  while (kept.length && /^\s*(?:-{3,})?\s*$/.test(kept.at(-1))) kept.pop();
  return kept.join(text.includes("\r\n") ? "\r\n" : "\n");
}

/** What is wrong with each commit that `git log` lists for these revisions. */
export function commitProblems(revisions, cwd = process.cwd()) {
  const log = execFileSync("git", ["log", "--format=%h%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e", ...revisions, "--"],
    { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  return log.split("\x1e").map(record => record.trimStart()).filter(Boolean).flatMap(record => {
    const [commit, author, authorEmail, committer, committerEmail, message] = record.split("\x1f");
    return [
      ...(isClaude(author, authorEmail) || isClaude(committer, committerEmail) ? [`${commit}: Claude is its author or committer`] : []),
      ...message.replace(HIDDEN_COMMENT, comment => `\n${comment.replace(/\s+/g, " ")}\n`).split(/\r?\n/)
        .filter(line => isAttribution(line) || line.replace(HIDDEN_COMMENT, "") !== line)
        .map(line => `${commit}: ${line.trim()}`),
    ];
  });
}

async function cleanPullRequest() {
  const { GITHUB_API_URL = "https://api.github.com", GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;
  const { number } = JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")).pull_request;
  const request = async options => {
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/pulls/${number}`, {
      ...options,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${GITHUB_TOKEN}`, "content-type": "application/json" },
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for pull request ${number}.`);
    return response.json();
  };
  // The event holds the text from when it was sent, which may have been edited since.
  const text = (await request()).body ?? "";
  const body = cleanDescription(text);
  if (body === text) return console.log("The description has no attribution.");
  await request({ method: "PATCH", body: JSON.stringify({ body }) });
  console.log("Removed attribution from the description.");
}

async function main([mode, ...revisions]) {
  if (mode === "--pull-request") return cleanPullRequest();
  if (mode !== "--commits" || !revisions.length) {
    console.error("Usage: node scripts/check-attribution.mjs --commits <revisions> | --pull-request");
    process.exit(2);
  }
  const problems = commitProblems(revisions);
  if (!problems.length) return;
  console.error(`Commits here carry no attribution to Claude. Reword these, for example with git commit --amend:\n${problems.join("\n")}`);
  process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
